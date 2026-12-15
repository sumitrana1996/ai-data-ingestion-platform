import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { actorOf } from '../auth/principal.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type HygieneFact, DEFAULT_STALE_DAYS, RELATED_DISTANCE, findPairs, findStale, pairKey } from './memory-hygiene.js';
import { retainArgs } from './memory-rules.js';
import { MemoryService, type MemoryCtx } from './memory.service.js';

/** Only the newest facts are compared: a pairwise scan of a huge bank would be slow and mostly noise. */
const SCAN_LIMIT = 400;

export const resolveBody = z.discriminatedUnion('action', [
  /** Keep one fact and retire the other, which stays in history as replaced. */
  z.object({ action: z.literal('keep'), keep_id: uuid, drop_id: uuid }),
  /** Replace both facts with one corrected fact. */
  z.object({
    action: z.literal('merge'),
    ids: z.tuple([uuid, uuid]),
    content: retainArgs.shape.content,
    context: retainArgs.shape.context,
  }),
  /** Both are right: stop suggesting this pair. */
  z.object({ action: z.literal('keep_both'), ids: z.tuple([uuid, uuid]) }),
]);
export type ResolveBody = z.infer<typeof resolveBody>;

const view = (f: HygieneFact) => ({
  id: f.id,
  content: f.content,
  tags: f.tags,
  created_at: f.createdAt.toISOString(),
});

/** Finds duplicate, contradicting and stale facts in a project's bank and applies a person's decision. */
@Injectable()
export class MemoryHygieneService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
    private readonly audit: AuditService,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  async report(ctx: MemoryCtx, staleDays = DEFAULT_STALE_DAYS, now = new Date()) {
    const where = { organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' as const };
    const rows = await this.prisma.memory.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SCAN_LIMIT,
      select: { id: true, content: true, tags: true, createdAt: true },
    });
    const total = await this.prisma.memory.count({ where });
    const distances = await this.vectorDistances(ctx);
    const dismissedRows = await this.prisma.memoryHygieneDismissal.findMany({
      where: { organizationId: ctx.organizationId, projectId: ctx.projectId },
      select: { pairKey: true },
    });
    const pairs = findPairs(rows, distances, new Set(dismissedRows.map((d) => d.pairKey)));
    const stale = findStale(rows, now, staleDays).slice(0, 50);
    return {
      scanned: rows.length,
      total,
      stale_after_days: staleDays,
      pairs: pairs.map((p) => ({ key: p.key, kind: p.kind, reason: p.reason, a: view(p.a), b: view(p.b) })),
      stale: stale.map((f) => ({ ...view(f), age_days: Math.floor((now.getTime() - f.createdAt.getTime()) / 86_400_000) })),
    };
  }

  async resolve(body: ResolveBody, ctx: MemoryCtx) {
    const scope = { organizationId: ctx.organizationId, projectId: ctx.projectId };
    if (body.action === 'keep_both') {
      await this.requireActive(body.ids, ctx);
      await this.prisma.memoryHygieneDismissal.upsert({
        where: { projectId_pairKey: { projectId: ctx.projectId, pairKey: pairKey(body.ids[0], body.ids[1]) } },
        create: { ...scope, pairKey: pairKey(body.ids[0], body.ids[1]), dismissedBy: actorOf(ctx.principal) },
        update: {},
      });
      await this.audit.record(ctx.principal, 'memory.hygiene_keep_both', `project:${ctx.projectId}`, { ids: body.ids });
      return { action: body.action };
    }
    if (body.action === 'keep') {
      if (body.keep_id === body.drop_id) throw ApiError.badRequest('Pick two different facts');
      await this.requireActive([body.keep_id, body.drop_id], ctx);
      const changed = await this.prisma.memory.updateMany({ where: { id: body.drop_id, ...scope, status: 'ACTIVE' }, data: { status: 'SUPERSEDED' } });
      if (changed.count === 0) throw ApiError.conflict('memory_changed', 'The fact was changed by someone else. Reload and try again.');
      await this.audit.record(ctx.principal, 'memory.hygiene_keep', `memory:${body.drop_id}`, { kept: body.keep_id });
      return { action: body.action, kept: body.keep_id, replaced: body.drop_id };
    }
    // merge: the first fact is superseded by the new text, the second is retired with it, and its documents carry over.
    const [first, second] = body.ids;
    if (first === second) throw ApiError.badRequest('Pick two different facts');
    await this.requireActive(body.ids, ctx);
    const secondFact = await this.prisma.memory.findFirstOrThrow({ where: { id: second, ...scope }, include: { links: true } });
    const firstFact = await this.prisma.memory.findFirstOrThrow({ where: { id: first, ...scope } });
    const tags = [...new Set([...firstFact.tags, ...secondFact.tags])].slice(0, 10);
    const created = await this.memory.supersede({ memory_id: first, content: body.content, context: body.context, tags }, ctx);
    const links = secondFact.links.map((l) => l.documentId);
    if (links.length) {
      await this.prisma.memoryLink.createMany({
        data: links.map((documentId) => ({ ...scope, memoryId: created.id, documentId })),
        skipDuplicates: true,
      });
    }
    await this.prisma.memory.updateMany({ where: { id: second, ...scope, status: 'ACTIVE' }, data: { status: 'SUPERSEDED' } });
    await this.audit.record(ctx.principal, 'memory.hygiene_merge', `memory:${created.id}`, { merged: body.ids });
    return { action: body.action, id: created.id, replaced: body.ids };
  }

  private async requireActive(ids: readonly string[], ctx: MemoryCtx) {
    const found = await this.prisma.memory.count({
      where: { id: { in: [...ids] }, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' },
    });
    if (found !== new Set(ids).size) throw ApiError.notFound('Memory');
  }

  /** Cosine distances between active facts that sit close together, keyed by pair. Empty when nothing is embedded. */
  private async vectorDistances(ctx: MemoryCtx): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<{ a: string; b: string; d: number }[]>`
      WITH recent AS (
        SELECT id, embedding FROM memories
        WHERE organization_id = ${ctx.organizationId}::uuid AND project_id = ${ctx.projectId}::uuid AND status = 'ACTIVE'
          AND embedding IS NOT NULL AND embedding_model = ${this.embeddings.modelId} AND embedding_dimensions = ${this.embeddings.dimensions}
        ORDER BY created_at DESC LIMIT ${SCAN_LIMIT}
      )
      SELECT x.id AS a, y.id AS b, (x.embedding <=> y.embedding)::float8 AS d
      FROM recent x JOIN recent y ON x.id < y.id
      WHERE (x.embedding <=> y.embedding) < ${RELATED_DISTANCE}`;
    return new Map(rows.map((r) => [pairKey(r.a, r.b), Number(r.d)]));
  }
}
