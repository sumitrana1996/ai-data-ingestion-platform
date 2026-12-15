import { Inject, Injectable, Logger } from '@nestjs/common';
import { sourceWhere, viewerOf } from '../sources/source-access.js';
import type { z } from 'zod';
import { actorOf, type Principal } from '../auth/principal.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHAT_PROVIDER, type ChatProvider } from './chat-provider.js';
import { type ExportSource, looksLikeInstruction, parseExport } from './export-parser.js';
import {
  contentHash,
  type forgetArgs,
  type recallArgs,
  type reflectArgs,
  retainArgs,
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

  // ---- importing exports from other AI apps ----

  /**
   * Drafts facts from exports of other AI apps for a person to review. Nothing is saved here. The text is parsed as
   * data and never obeyed; anything that conflicts with the bank or with another draft is flagged and left
   * unselected, because choosing between conflicting facts is the person's job.
   */
  async draftImport(sources: ExportSource[], extraTags: string[], ctx: MemoryCtx): Promise<ImportDraftResult> {
    const seen = new Map<string, number>();
    const drafts: ImportDraft[] = [];
    let truncated = false;
    for (const src of sources) {
      for (const c of parseExport(src)) {
        const hash = contentHash(c.content);
        const dup = seen.get(hash);
        if (dup !== undefined) {
          const d = drafts[dup]!;
          if (!d.also_in.includes(c.source) && d.source !== c.source) d.also_in.push(c.source);
          continue;
        }
        if (drafts.length >= MAX_DRAFTS) {
          truncated = true;
          continue;
        }
        seen.set(hash, drafts.length);
        drafts.push({ index: drafts.length, content: c.content, context: c.context, tags: [...new Set(['imported', ...extraTags])], source: c.source, also_in: [], selected: true, issues: [], existing: [] });
      }
    }
    const vectors = await this.embedMany(drafts.map((d) => d.content));
    for (const d of drafts) {
      const parsed = retainArgs.safeParse({ content: d.content, context: d.context, tags: d.tags });
      if (!parsed.success) d.issues.push({ type: 'invalid', message: parsed.error.issues.map((i) => i.message).join('; ') });
      if (looksLikeInstruction(d.content)) {
        d.issues.push({ type: 'instruction_like', message: 'This line talks to an AI agent. It was imported as text only; check that it is a real fact before saving.' });
      }
      const saved = await this.findActive(contentHash(d.content), ctx);
      if (saved) {
        d.issues.push({ type: 'already_saved', message: 'This fact is already in the bank.' });
        d.existing.push({ id: saved.id, content: saved.content });
      } else {
        const vec = vectors[d.index];
        if (vec) {
          for (const e of await this.findSimilar(vec, ctx, IMPORT_SIMILAR_DISTANCE)) {
            d.existing.push({ id: e.id, content: e.content });
          }
          if (d.existing.length) d.issues.push({ type: 'conflicts_with_existing', message: 'A similar fact is already saved. Keep the new one only if the old one is out of date.' });
        }
      }
    }
    // Drafts that are close to each other but not the same may disagree (for example two exports with different cities).
    for (const a of drafts) {
      const va = vectors[a.index];
      if (!va) continue;
      const near = drafts.filter((b) => b.index !== a.index && vectors[b.index] && cosineDistance(va, vectors[b.index]!) < IMPORT_SIMILAR_DISTANCE);
      if (near.length) a.issues.push({ type: 'conflicts_with_draft', message: 'Another imported line says something very similar. Pick the one that is right.', refs: near.map((b) => b.index) });
    }
    for (const d of drafts) d.selected = d.issues.length === 0;
    return { drafts, truncated };
  }

  /** Saves the facts a person approved after review. Each one goes through the normal retain rules. */
  async commitImport(facts: unknown[], ctx: MemoryCtx): Promise<ImportCommitResult[]> {
    const results: ImportCommitResult[] = [];
    for (const [index, raw] of facts.entries()) {
      const parsed = retainArgs.safeParse({ ...(raw as object), tags: [...new Set(['imported', ...(((raw as { tags?: unknown })?.tags as string[] | undefined) ?? [])])] });
      if (!parsed.success) {
        results.push({ index, status: 'error', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'fact'}: ${i.message}`).join('; ') });
        continue;
      }
      try {
        const r = await this.retain(parsed.data, ctx);
        results.push({ index, status: r.created ? 'created' : 'duplicate', id: r.id });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        results.push({ index, status: 'error', message: err.message });
      }
    }
    await this.audit.record(ctx.principal, 'memory.import_review', `project:${ctx.projectId}`, {
      saved: results.filter((r) => r.status === 'created').length,
      submitted: facts.length,
    });
    return results;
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
      where: { id: { in: unique }, organizationId: ctx.organizationId, projectId: ctx.projectId, status: 'ACTIVE', source: sourceWhere(viewerOf(ctx.principal)) },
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
      where: { memoryId: { in: memoryIds }, organizationId: ctx.organizationId, projectId: ctx.projectId, document: { status: 'ACTIVE', source: sourceWhere(viewerOf(ctx.principal)) } },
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

  /** Embeds many texts in one call. Best effort, like embed(). */
  private async embedMany(texts: string[]): Promise<(number[] | null)[]> {
    if (texts.length === 0) return [];
    try {
      const out: (number[] | null)[] = [];
      for (let i = 0; i < texts.length; i += 96) out.push(...(await this.embeddings.embed(texts.slice(i, i + 96))));
      return out;
    } catch (err) {
      this.logger.warn(`Embedding failed for import drafts: ${err instanceof Error ? err.message : String(err)}`);
      return texts.map(() => null);
    }
  }

  private async findSimilar(vector: number[], ctx: MemoryCtx, maxDistance = SIMILAR_DISTANCE) {
    const literal = `[${vector.join(',')}]`;
    const rows = await this.prisma.$queryRaw<MemoryRow[]>`
      SELECT m.id, m.content, m.context, m.tags, m.created_by, m.created_at
      FROM memories m
      WHERE m.organization_id = ${ctx.organizationId}::uuid AND m.project_id = ${ctx.projectId}::uuid AND m.status = 'ACTIVE'
        AND m.embedding_model = ${this.embeddings.modelId} AND m.embedding_dimensions = ${this.embeddings.dimensions}
        AND (m.embedding <=> ${literal}::vector) < ${maxDistance}
      ORDER BY m.embedding <=> ${literal}::vector LIMIT 3`;
    return rows.map((r) => view(r));
  }
}

const MAX_DRAFTS = 300;
/** Looser than retain's check: imported text is compared without its context, so matches score a little lower. */
const IMPORT_SIMILAR_DISTANCE = 0.35;

function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export interface ImportDraft {
  index: number;
  content: string;
  context: string;
  tags: string[];
  source: string;
  also_in: string[];
  /** Pre-ticked in the review. Anything with an issue starts unticked. */
  selected: boolean;
  issues: { type: 'invalid' | 'instruction_like' | 'already_saved' | 'conflicts_with_existing' | 'conflicts_with_draft'; message: string; refs?: number[] }[];
  existing: { id: string; content: string }[];
}
export interface ImportDraftResult {
  drafts: ImportDraft[];
  truncated: boolean;
}
export interface ImportCommitResult {
  index: number;
  status: 'created' | 'duplicate' | 'error';
  id?: string;
  message?: string;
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
