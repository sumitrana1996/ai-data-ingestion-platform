import { Inject, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { actorOf, type Principal } from '../auth/principal.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHAT_PROVIDER, type ChatProvider } from './chat-provider.js';
import {
  contentHash,
  type forgetArgs,
  type recallArgs,
  type reflectArgs,
  type retainArgs,
  statusTags,
  type supersedeArgs,
  type wrapUpArgs,
} from './memory-rules.js';

export interface MemoryCtx {
  principal: Principal;
  organizationId: string;
  projectId: string;
}

/** Candidates taken from each ranking before fusion, and the constant for reciprocal rank fusion. */
const CANDIDATES = 50;
const RRF_K = 60;
/** Cosine distance under which an existing fact is reported as similar to a new one. */
const SIMILAR_DISTANCE = 0.25;
/** Vector matches farther than this (cosine distance) are noise, not answers. */
const MAX_DISTANCE = 0.8;

interface MemoryRow {
  id: string;
  content: string;
  context: string;
  tags: string[];
  created_by: string;
  created_at: Date;
  score?: number;
}

export interface DocRef {
  id: string;
  title: string | null;
  source_id: string;
}

const view = (r: MemoryRow, docs: DocRef[] = []) => ({
  id: r.id,
  content: r.content,
  context: r.context,
  tags: r.tags,
  saved_by: r.created_by,
  saved_at: r.created_at.toISOString(),
  documents: docs,
  ...(r.score === undefined ? {} : { score: Number(r.score) }),
});

type Db = Prisma.TransactionClient;

/** The memory bank: short durable facts per project. One bank per project, shared by every key of that project. */
@Injectable()
export class MemoryService {
  private readonly logger = new Logger(MemoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(EmbeddingProvider) private readonly embeddings: EmbeddingProvider,
    @Inject(CHAT_PROVIDER) private readonly chat: ChatProvider | null,
  ) {}

  get reflectEnabled(): boolean {
    return this.chat !== null;
  }

  async retain(args: z.infer<typeof retainArgs>, ctx: MemoryCtx) {
    const hash = contentHash(args.content);
    const documentIds = await this.checkDocuments(args.document_ids, ctx);
    const existing = await this.findActive(hash, ctx);
    // Retrying a save that already landed (for example after a timeout) returns the same fact, not a duplicate.
    if (existing) {
      await this.link(this.prisma, existing.id, documentIds, ctx);
      return { id: existing.id, created: false, similar: [] };
    }
    const vector = await this.embed(args.content, args.context);
    const similar = vector ? await this.findSimilar(vector, ctx) : [];
    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const newId = await this.insert(tx, { ...args, hash, vector, supersedesId: null }, ctx);
        await this.link(tx, newId, documentIds, ctx);
        return newId;
      });
      return { id, created: true, similar };
    } catch (err) {
      // A concurrent identical retain won the race on the unique index.
      if (isUniqueViolation(err)) {
        const winner = await this.findActive(hash, ctx);
        if (winner) return { id: winner.id, created: false, similar: [] };
      }
      throw err;
    }
  }

  /** Replaces a fact with a corrected one and keeps the old one as history. */
  async supersede(args: z.infer<typeof supersedeArgs>, ctx: MemoryCtx) {
    const old = await this.prisma.memory.findFirst({
      where: { id: args.memory_id, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' },
      include: { links: true },
    });
    if (!old) throw ApiError.notFound('Memory');
    const hash = contentHash(args.content);
    if (hash === old.contentHash) throw ApiError.badRequest('The new content is the same as the fact it replaces');
    const duplicate = await this.findActive(hash, ctx);
    if (duplicate) throw ApiError.conflict('duplicate_memory', 'This fact is already saved', { id: duplicate.id });
    const documentIds = await this.checkDocuments(args.document_ids ?? old.links.map((l) => l.documentId), ctx);
    const vector = await this.embed(args.content, args.context);
    const id = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.memory.updateMany({ where: { id: old.id, status: 'ACTIVE' }, data: { status: 'SUPERSEDED' } });
      if (changed.count === 0) throw ApiError.conflict('memory_changed', 'The fact was changed by someone else. Recall it again.');
      const newId = await this.insert(tx, { content: args.content, context: args.context, tags: args.tags ?? old.tags, hash, vector, supersedesId: old.id }, ctx);
      await this.link(tx, newId, documentIds, ctx);
      return newId;
    });
    return { id, replaced: old.id };
  }

  /**
   * The wrap-up fact: one current status per project, tagged status and project:<name>. A new one replaces the
   * previous status fact, so the bank never holds a pile of stale status notes.
   */
  async wrapUp(args: z.infer<typeof wrapUpArgs>, ctx: MemoryCtx) {
    const tags = statusTags(args.project);
    const previous = await this.prisma.memory.findFirst({
      where: { organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE', tags: { hasEvery: tags } },
      orderBy: { createdAt: 'desc' },
    });
    if (previous && previous.contentHash === contentHash(args.status)) return { id: previous.id, created: false, replaced: null };
    if (previous) {
      const r = await this.supersede({ memory_id: previous.id, content: args.status, context: args.context, tags, document_ids: args.document_ids }, ctx);
      return { id: r.id, created: true, replaced: r.replaced };
    }
    const r = await this.retain({ content: args.status, context: args.context, tags, document_ids: args.document_ids }, ctx);
    return { id: r.id, created: r.created, replaced: null };
  }

  async recall(args: z.infer<typeof recallArgs>, ctx: MemoryCtx) {
    const rows = await this.search(args.query, args.top_k, args.tags, ctx);
    const links = await this.docsFor(rows.map((r) => r.id), ctx);
    return { memories: rows.map((r) => view(r, links.get(r.id))) };
  }

  /** Answers a question by composing several facts with the configured chat model. Off unless a model is configured. */
  async reflect(args: z.infer<typeof reflectArgs>, ctx: MemoryCtx) {
    if (!this.chat) throw ApiError.badRequest('reflect is not enabled on this server. Use recall instead.');
    const rows = await this.search(args.question, args.top_k, args.tags, ctx);
    if (rows.length === 0) return { answer: 'No saved facts match this question.', sources: [] as string[], model: this.chat.name };
    const facts = rows.map((r) => `- [${r.id}] ${r.content} (context: ${r.context})`).join('\n');
    const answer = await this.chat.complete(
      'You answer questions for a person using only the saved facts below. If the facts do not answer the question, say so. Be brief. Never invent facts.',
      `Question: ${args.question}\n\nSaved facts:\n${facts}`,
    );
    return { answer, sources: rows.map((r) => r.id), model: this.chat.name };
  }

  async forget(args: z.infer<typeof forgetArgs>, ctx: MemoryCtx) {
    const result = await this.prisma.memory.updateMany({
      where: { id: args.memory_id, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' },
      data: { status: 'DELETED' },
    });
    if (result.count === 0) throw ApiError.notFound('Memory');
    await this.audit.record(ctx.principal, 'memory.forget', `memory:${args.memory_id}`);
    return { id: args.memory_id, forgotten: true };
  }

  /** Restores facts from an export (NDJSON lines of type "memory"). Facts already present are skipped. */
  async importFacts(records: ImportRecord[], ctx: MemoryCtx) {
    let imported = 0;
    let skipped = 0;
    for (const r of records) {
      const hash = contentHash(r.content);
      const twin = await this.prisma.memory.findFirst({
        where: { projectId: ctx.projectId, organizationId: ctx.organizationId, contentHash: hash, status: r.status },
      });
      if (twin) {
        skipped += 1;
        continue;
      }
      const vector = r.status === 'ACTIVE' ? await this.embed(r.content, r.context) : null;
      const docIds = await this.checkDocuments(r.document_ids, ctx, true);
      try {
        await this.prisma.$transaction(async (tx) => {
          const id = await this.insert(tx, { content: r.content, context: r.context, tags: r.tags, hash, vector, supersedesId: null, status: r.status, createdBy: r.created_by, createdAt: r.created_at }, ctx);
          await this.link(tx, id, docIds, ctx);
        });
        imported += 1;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        skipped += 1;
      }
    }
    return { imported, skipped };
  }

  // ---- helpers ----

  private async search(query: string, topK: number, tags: string[] | undefined, ctx: MemoryCtx): Promise<MemoryRow[]> {
    const tagFilter = tags?.length ? Prisma.sql`AND m.tags @> ${tags}::text[]` : Prisma.empty;
    const vector = await this.embed(query);
    const base = Prisma.sql`m.organization_id = ${ctx.organizationId}::uuid AND m.project_id = ${ctx.projectId}::uuid AND m.status = 'ACTIVE' ${tagFilter}`;
    const literal = vector ? `[${vector.join(',')}]` : '';
    // Without tags, vector matches that are too far away are noise. With tags the caller has narrowed the set on purpose.
    const farFilter = tags?.length ? Prisma.empty : Prisma.sql`AND (m.embedding <=> ${literal}::vector) < ${MAX_DISTANCE}`;
    // Natural-language questions rarely contain only words from one fact, so keyword search matches any term.
    const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])].slice(0, 12);
    const tsquery = terms.length ? terms.join(' | ') : 'zzznomatch';
    // A bank is small (facts, not documents), so the vector ranking is an exact scan within one project.
    const vecCte = vector
      ? Prisma.sql`SELECT m.id, ROW_NUMBER() OVER (ORDER BY m.embedding <=> ${literal}::vector) AS rnk
          FROM memories m
          WHERE ${base} AND m.embedding_model = ${this.embeddings.modelId} AND m.embedding_dimensions = ${this.embeddings.dimensions}
            ${farFilter}
          ORDER BY m.embedding <=> ${literal}::vector
          LIMIT ${CANDIDATES}`
      : Prisma.sql`SELECT NULL::uuid AS id, 0::bigint AS rnk WHERE false`;
    return this.prisma.$queryRaw<MemoryRow[]>`
      WITH
      vec AS (${vecCte}),
      fts AS (
        SELECT m.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(m.content_tsv, q.tsq) DESC) AS rnk
        FROM memories m CROSS JOIN (SELECT to_tsquery('english', ${tsquery}) AS tsq) q
        WHERE ${base} AND m.content_tsv @@ q.tsq
        ORDER BY ts_rank_cd(m.content_tsv, q.tsq) DESC
        LIMIT ${CANDIDATES}
      ),
      fused AS (
        SELECT id, SUM(1.0 / (${RRF_K} + rnk))::float8 AS score
        FROM (SELECT id, rnk FROM vec UNION ALL SELECT id, rnk FROM fts) ranked
        GROUP BY id ORDER BY score DESC LIMIT ${topK}
      )
      SELECT m.id, m.content, m.context, m.tags, m.created_by, m.created_at, f.score
      FROM fused f JOIN memories m ON m.id = f.id
      ORDER BY f.score DESC, m.id`;
  }

  private findActive(hash: string, ctx: MemoryCtx) {
    return this.prisma.memory.findFirst({
      where: { projectId: ctx.projectId, organizationId: ctx.organizationId, contentHash: hash, status: 'ACTIVE' },
    });
  }

  private async insert(
    tx: Db,
    f: {
      content: string;
      context: string;
      tags: string[];
      hash: string;
      vector: number[] | null;
      supersedesId: string | null;
      status?: 'ACTIVE' | 'SUPERSEDED' | 'DELETED';
      createdBy?: string;
      createdAt?: Date;
    },
    ctx: MemoryCtx,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await tx.$executeRaw`
      INSERT INTO memories (id, organization_id, project_id, content, context, tags, content_hash, created_by, status,
                            supersedes_id, embedding_model, embedding_dimensions, embedding, created_at, updated_at)
      VALUES (${id}::uuid, ${ctx.organizationId}::uuid, ${ctx.projectId}::uuid, ${f.content}, ${f.context},
              ${f.tags}::text[], ${f.hash}, ${f.createdBy ?? actorOf(ctx.principal)}, ${f.status ?? 'ACTIVE'}::memory_status,
              ${f.supersedesId}::uuid,
              ${f.vector ? this.embeddings.modelId : null}, ${f.vector ? this.embeddings.dimensions : null},
              ${f.vector ? `[${f.vector.join(',')}]` : null}::vector, ${f.createdAt ?? new Date()}, now())`;
    return id;
  }

  /** Document ids must be active documents of this project. */
  private async checkDocuments(ids: string[], ctx: MemoryCtx, lenient = false): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const found = await this.prisma.document.findMany({
      where: { id: { in: unique }, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (lenient) return found.map((d) => d.id);
    if (found.length !== unique.length) {
      const known = new Set(found.map((d) => d.id));
      throw ApiError.badRequest(`Unknown document id: ${unique.filter((i) => !known.has(i)).join(', ')}. Use ids from search or list_documents.`);
    }
    return unique;
  }

  private async link(db: Db | PrismaService, memoryId: string, documentIds: string[], ctx: MemoryCtx) {
    if (documentIds.length === 0) return;
    await db.memoryLink.createMany({
      data: documentIds.map((documentId) => ({ organizationId: ctx.organizationId, projectId: ctx.projectId, memoryId, documentId })),
      skipDuplicates: true,
    });
  }

  private async docsFor(memoryIds: string[], ctx: MemoryCtx): Promise<Map<string, DocRef[]>> {
    const map = new Map<string, DocRef[]>();
    if (memoryIds.length === 0) return map;
    const links = await this.prisma.memoryLink.findMany({
      where: { memoryId: { in: memoryIds }, organizationId: ctx.organizationId, projectId: ctx.projectId, document: { status: 'ACTIVE' } },
      include: { document: { select: { id: true, title: true, sourceId: true } } },
    });
    for (const l of links) {
      const list = map.get(l.memoryId) ?? [];
      list.push({ id: l.document.id, title: l.document.title, source_id: l.document.sourceId });
      map.set(l.memoryId, list);
    }
    return map;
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

  private async findSimilar(vector: number[], ctx: MemoryCtx) {
    const literal = `[${vector.join(',')}]`;
    const rows = await this.prisma.$queryRaw<MemoryRow[]>`
      SELECT m.id, m.content, m.context, m.tags, m.created_by, m.created_at
      FROM memories m
      WHERE m.organization_id = ${ctx.organizationId}::uuid AND m.project_id = ${ctx.projectId}::uuid AND m.status = 'ACTIVE'
        AND m.embedding_model = ${this.embeddings.modelId} AND m.embedding_dimensions = ${this.embeddings.dimensions}
        AND (m.embedding <=> ${literal}::vector) < ${SIMILAR_DISTANCE}
      ORDER BY m.embedding <=> ${literal}::vector LIMIT 3`;
    return rows.map((r) => view(r));
  }
}

export interface ImportRecord {
  content: string;
  context: string;
  tags: string[];
  status: 'ACTIVE' | 'SUPERSEDED' | 'DELETED';
  created_by: string;
  created_at: Date;
  document_ids: string[];
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null;
  return (e?.code === 'P2010' && e.meta?.code === '23505') || e?.code === 'P2002';
}
