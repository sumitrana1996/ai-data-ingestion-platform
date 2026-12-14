import { Inject, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { actorOf, type Principal } from '../auth/principal.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { contentHash, type forgetArgs, type recallArgs, type retainArgs } from './memory-rules.js';

interface Ctx {
  principal: Principal;
  organizationId: string;
  projectId: string;
}

/** Candidates taken from each ranking before fusion, and the constant for reciprocal rank fusion. */
const CANDIDATES = 50;
const RRF_K = 60;
/** Cosine distance under which an existing fact is reported as similar to a new one. */
const SIMILAR_DISTANCE = 0.25;

interface MemoryRow {
  id: string;
  content: string;
  context: string;
  tags: string[];
  created_by: string;
  created_at: Date;
  score?: number;
}

const view = (r: MemoryRow) => ({
  id: r.id,
  content: r.content,
  context: r.context,
  tags: r.tags,
  saved_by: r.created_by,
  saved_at: r.created_at.toISOString(),
  ...(r.score === undefined ? {} : { score: Number(r.score) }),
});

/** The memory bank: short durable facts per project. One bank per project, shared by every key of that project. */
@Injectable()
export class MemoryService {
  private readonly logger = new Logger(MemoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(EmbeddingProvider) private readonly embeddings: EmbeddingProvider,
  ) {}

  async retain(args: z.infer<typeof retainArgs>, ctx: Ctx) {
    const hash = contentHash(args.content);
    const existing = await this.prisma.memory.findFirst({
      where: { projectId: ctx.projectId, organizationId: ctx.organizationId, contentHash: hash, status: 'ACTIVE' },
    });
    // Retrying a save that already landed (for example after a timeout) returns the same fact, not a duplicate.
    if (existing) return { id: existing.id, created: false, similar: [] };

    const vector = await this.embed(args.content, args.context);
    const similar = vector ? await this.findSimilar(vector, ctx) : [];

    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRaw`
        INSERT INTO memories (id, organization_id, project_id, content, context, tags, content_hash, created_by,
                              embedding_model, embedding_dimensions, embedding, updated_at)
        VALUES (${id}::uuid, ${ctx.organizationId}::uuid, ${ctx.projectId}::uuid, ${args.content}, ${args.context},
                ${args.tags}::text[], ${hash}, ${actorOf(ctx.principal)},
                ${vector ? this.embeddings.modelId : null}, ${vector ? this.embeddings.dimensions : null},
                ${vector ? `[${vector.join(',')}]` : null}::vector, now())`;
    } catch (err) {
      // A concurrent identical retain won the race on the unique index.
      if (isUniqueViolation(err)) {
        const winner = await this.prisma.memory.findFirstOrThrow({
          where: { projectId: ctx.projectId, organizationId: ctx.organizationId, contentHash: hash, status: 'ACTIVE' },
        });
        return { id: winner.id, created: false, similar: [] };
      }
      throw err;
    }
    return { id, created: true, similar };
  }

  async recall(args: z.infer<typeof recallArgs>, ctx: Ctx) {
    const tagFilter = args.tags?.length ? Prisma.sql`AND m.tags @> ${args.tags}::text[]` : Prisma.empty;
    const vector = await this.embed(args.query);
    const base = Prisma.sql`m.organization_id = ${ctx.organizationId}::uuid AND m.project_id = ${ctx.projectId}::uuid AND m.status = 'ACTIVE' ${tagFilter}`;

    const vecCte = vector
      ? Prisma.sql`SELECT m.id, ROW_NUMBER() OVER (ORDER BY m.embedding <=> ${`[${vector.join(',')}]`}::vector) AS rnk
          FROM memories m
          WHERE ${base} AND m.embedding_model = ${this.embeddings.modelId} AND m.embedding_dimensions = ${this.embeddings.dimensions}
          ORDER BY m.embedding <=> ${`[${vector.join(',')}]`}::vector
          LIMIT ${CANDIDATES}`
      : Prisma.sql`SELECT NULL::uuid AS id, 0::bigint AS rnk WHERE false`;

    // A bank is small (facts, not documents), so the vector ranking is an exact scan within one project.
    const rows = await this.prisma.$queryRaw<MemoryRow[]>`
      WITH
      vec AS (${vecCte}),
      fts AS (
        SELECT m.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(m.content_tsv, q.tsq) DESC) AS rnk
        FROM memories m CROSS JOIN (SELECT websearch_to_tsquery('english', ${args.query}) AS tsq) q
        WHERE ${base} AND m.content_tsv @@ q.tsq
        ORDER BY ts_rank_cd(m.content_tsv, q.tsq) DESC
        LIMIT ${CANDIDATES}
      ),
      fused AS (
        SELECT id, SUM(1.0 / (${RRF_K} + rnk))::float8 AS score
        FROM (SELECT id, rnk FROM vec UNION ALL SELECT id, rnk FROM fts) ranked
        GROUP BY id ORDER BY score DESC LIMIT ${args.top_k}
      )
      SELECT m.id, m.content, m.context, m.tags, m.created_by, m.created_at, f.score
      FROM fused f JOIN memories m ON m.id = f.id
      ORDER BY f.score DESC, m.id`;
    return { memories: rows.map(view) };
  }

  async forget(args: z.infer<typeof forgetArgs>, ctx: Ctx) {
    const result = await this.prisma.memory.updateMany({
      where: { id: args.memory_id, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' },
      data: { status: 'DELETED' },
    });
    if (result.count === 0) throw ApiError.notFound('Memory');
    await this.audit.record(ctx.principal, 'memory.forget', `memory:${args.memory_id}`);
    return { id: args.memory_id, forgotten: true };
  }

  /** Embedding is best effort: without it a fact is still saved and found by keyword. */
  private async embed(...texts: string[]): Promise<number[] | null> {
    try {
      const [vector] = await this.embeddings.embed([texts.join(' ')]);
      return vector ?? null;
    } catch (err) {
      this.logger.warn(`Embedding failed, using keyword search only: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async findSimilar(vector: number[], ctx: Ctx) {
    const literal = `[${vector.join(',')}]`;
    const rows = await this.prisma.$queryRaw<MemoryRow[]>`
      SELECT m.id, m.content, m.context, m.tags, m.created_by, m.created_at
      FROM memories m
      WHERE m.organization_id = ${ctx.organizationId}::uuid AND m.project_id = ${ctx.projectId}::uuid AND m.status = 'ACTIVE'
        AND m.embedding_model = ${this.embeddings.modelId} AND m.embedding_dimensions = ${this.embeddings.dimensions}
        AND (m.embedding <=> ${literal}::vector) < ${SIMILAR_DISTANCE}
      ORDER BY m.embedding <=> ${literal}::vector LIMIT 3`;
    return rows.map(view);
  }
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null;
  return e?.code === 'P2010' && e.meta?.code === '23505' || e?.code === 'P2002';
}
