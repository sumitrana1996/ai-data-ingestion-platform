import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type SourceViewer, sourceWhere } from '../sources/source-access.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ObjectStorage } from '../storage/object-storage.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export interface CallLog {
  organizationId: string;
  projectId: string;
  apiKeyId: string;
  tool: string;
  query?: string | null;
  resultCount: number;
  latencyMs: number;
  ok: boolean;
  error?: string | null;
}

/**
 * Everything around the memory bank that is not the bank itself: the agent registry, the access log, the daily
 * backup and recall brief, and the health summary. The daily jobs are idempotent, so running them hourly (or from
 * several API instances) only ever does each piece of work once per day.
 */
@Injectable()
export class MemoryOpsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MemoryOpsService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ObjectStorage,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    if (this.config.MEMORY_JOBS !== 'on' || this.config.NODE_ENV === 'test') return;
    const tick = () => this.runDaily().catch((e: unknown) => this.logger.error(`Daily memory jobs failed: ${String(e)}`));
    setTimeout(tick, 60_000).unref();
    this.timer = setInterval(tick, 60 * 60 * 1000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- registry and access log ----

  /** Registers the calling key as an agent on first use and records that it was seen. */
  async touchAgent(organizationId: string, projectId: string, apiKeyId: string): Promise<string> {
    const updated = await this.prisma.agent.updateMany({ where: { apiKeyId }, data: { lastSeenAt: new Date() } });
    if (updated.count === 0) {
      const key = await this.prisma.apiKey.findUnique({ where: { id: apiKeyId } });
      try {
        await this.prisma.agent.create({ data: { organizationId, projectId, apiKeyId, name: key?.name ?? 'agent', lastSeenAt: new Date() } });
      } catch {
        // Created by a concurrent call.
      }
    }
    const agent = await this.prisma.agent.findUnique({ where: { apiKeyId } });
    return agent?.name ?? 'agent';
  }

  async logCall(c: CallLog): Promise<void> {
    try {
      const agentName = await this.touchAgent(c.organizationId, c.projectId, c.apiKeyId);
      await this.prisma.memoryAccessLog.create({
        data: {
          organizationId: c.organizationId,
          projectId: c.projectId,
          apiKeyId: c.apiKeyId,
          agentName,
          tool: c.tool,
          query: this.config.MEMORY_LOG_QUERIES === 'on' ? (c.query?.slice(0, 500) ?? null) : null,
          resultCount: c.resultCount,
          latencyMs: c.latencyMs,
          ok: c.ok,
          error: c.error?.slice(0, 300) ?? null,
        },
      });
    } catch (err) {
      // Logging must never break a memory call.
      this.logger.warn(`Could not write memory access log: ${String(err)}`);
    }
  }

  // ---- export and backup ----

  /** The whole bank as NDJSON, one fact per line, with the documents each points to. Embeddings are rebuilt on import. */
  async exportNdjson(organizationId: string, projectId: string): Promise<{ body: string; count: number }> {
    const rows = await this.prisma.memory.findMany({
      where: { organizationId, projectId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { links: { select: { documentId: true } } },
    });
    const lines = rows.map((m) =>
      JSON.stringify({
        type: 'memory',
        id: m.id,
        content: m.content,
        context: m.context,
        tags: m.tags,
        status: m.status,
        supersedes_id: m.supersedesId,
        created_by: m.createdBy,
        created_at: m.createdAt.toISOString(),
        document_ids: m.links.map((l) => l.documentId),
      }),
    );
    return { body: lines.length ? `${lines.join('\n')}\n` : '', count: rows.length };
  }

  /** Writes today's export to object storage and keeps only the newest MEMORY_BACKUP_KEEP. */
  async backup(organizationId: string, projectId: string, now = new Date()): Promise<{ key: string; facts: number; kept: number }> {
    const { body, count } = await this.exportNdjson(organizationId, projectId);
    const prefix = `memory-backups/${organizationId}/${projectId}/`;
    const key = `${prefix}${isoDate(now)}.ndjson`;
    await this.storage.put(key, Buffer.from(body), 'application/x-ndjson');
    await this.prisma.memoryBackup.deleteMany({ where: { projectId, objectKey: key } });
    await this.prisma.memoryBackup.create({ data: { organizationId, projectId, objectKey: key, factCount: count } });
    const keys = await this.storage.list(prefix);
    const stale = keys.slice(0, Math.max(0, keys.length - this.config.MEMORY_BACKUP_KEEP));
    for (const k of stale) await this.storage.delete(k);
    if (stale.length) await this.prisma.memoryBackup.deleteMany({ where: { projectId, objectKey: { in: stale } } });
    return { key, facts: count, kept: keys.length - stale.length };
  }

  // ---- nightly brief ----

  /** A plain summary of the bank: current status per project, and what was added or replaced in the last day. */
  async generateBrief(organizationId: string, projectId: string, now = new Date()) {
    const since = new Date(now.getTime() - DAY_MS);
    const [status, added, replaced, total] = await Promise.all([
      this.prisma.memory.findMany({ where: { organizationId, projectId, status: 'ACTIVE', tags: { has: 'status' } }, orderBy: { createdAt: 'desc' }, take: 30 }),
      this.prisma.memory.findMany({ where: { organizationId, projectId, status: 'ACTIVE', createdAt: { gte: since }, NOT: { tags: { has: 'status' } } }, orderBy: { createdAt: 'desc' }, take: 40 }),
      this.prisma.memory.count({ where: { organizationId, projectId, status: 'SUPERSEDED', updatedAt: { gte: since } } }),
      this.prisma.memory.count({ where: { organizationId, projectId, status: 'ACTIVE' } }),
    ]);
    const line = (m: { content: string; context: string; tags: string[] }) => `- ${m.content} (${m.context})${m.tags.length ? ` [${m.tags.join(', ')}]` : ''}`;
    const body = [
      `# Recall brief for ${isoDate(now)}`,
      '',
      `${total} active facts in the bank. ${added.length} added and ${replaced} replaced in the last 24 hours.`,
      '',
      '## Where each project stands',
      ...(status.length ? status.map(line) : ['- No status facts yet. Agents save one at wrap-up.']),
      '',
      '## New in the last 24 hours',
      ...(added.length ? added.map(line) : ['- Nothing new.']),
      '',
    ].join('\n');
    const forDate = new Date(`${isoDate(now)}T00:00:00.000Z`);
    return this.prisma.memoryBrief.upsert({
      where: { projectId_forDate: { projectId, forDate } },
      create: { organizationId, projectId, forDate, body, factCount: total },
      update: { body, factCount: total },
    });
  }

  async latestBrief(organizationId: string, projectId: string) {
    return (
      (await this.prisma.memoryBrief.findFirst({ where: { organizationId, projectId }, orderBy: { forDate: 'desc' } })) ??
      this.generateBrief(organizationId, projectId)
    );
  }

  // ---- daily jobs ----

  /** Backs up and briefs every project that has facts and has not been done today. Also prunes old log rows. */
  async runDaily(now = new Date()): Promise<{ backups: number; briefs: number; pruned: number }> {
    const today = isoDate(now);
    const dayStart = new Date(`${today}T00:00:00.000Z`);
    const projects = await this.prisma.memory.groupBy({ by: ['organizationId', 'projectId'], where: { status: { not: 'DELETED' } } });
    let backups = 0;
    let briefs = 0;
    for (const p of projects) {
      const done = await this.prisma.memoryBackup.findFirst({ where: { projectId: p.projectId, createdAt: { gte: dayStart } } });
      if (!done) {
        await this.backup(p.organizationId, p.projectId, now);
        backups += 1;
      }
      const brief = await this.prisma.memoryBrief.findUnique({ where: { projectId_forDate: { projectId: p.projectId, forDate: dayStart } } });
      if (!brief) {
        await this.generateBrief(p.organizationId, p.projectId, now);
        briefs += 1;
      }
    }
    const cutoff = new Date(now.getTime() - this.config.MEMORY_LOG_DAYS * DAY_MS);
    const pruned = (await this.prisma.memoryAccessLog.deleteMany({ where: { createdAt: { lt: cutoff } } })).count;
    return { backups, briefs, pruned };
  }

  // ---- health ----

  async health(organizationId: string, projectId: string, now = new Date()) {
    const since = new Date(now.getTime() - DAY_MS);
    const where = { organizationId, projectId };
    const [active, lastFact, backup, brief, calls, failed, latency] = await Promise.all([
      this.prisma.memory.count({ where: { ...where, status: 'ACTIVE' } }),
      this.prisma.memory.findFirst({ where: { ...where, status: { not: 'DELETED' } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      this.prisma.memoryBackup.findFirst({ where, orderBy: { createdAt: 'desc' } }),
      this.prisma.memoryBrief.findFirst({ where, orderBy: { createdAt: 'desc' } }),
      this.prisma.memoryAccessLog.count({ where: { ...where, createdAt: { gte: since } } }),
      this.prisma.memoryAccessLog.count({ where: { ...where, createdAt: { gte: since }, ok: false } }),
      this.prisma.$queryRaw<{ p50: number | null; p95: number | null }[]>`
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95
        FROM memory_access_log
        WHERE organization_id = ${organizationId}::uuid AND project_id = ${projectId}::uuid
          AND tool = 'recall' AND created_at >= ${since}`,
    ]);
    const withoutVectors = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM memories
      WHERE organization_id = ${organizationId}::uuid AND project_id = ${projectId}::uuid AND status = 'ACTIVE' AND embedding IS NULL`;
    const missingVectors = Number(withoutVectors[0]?.n ?? 0);
    const issues: string[] = [];
    if (active > 0 && (!backup || now.getTime() - backup.createdAt.getTime() > 36 * 60 * 60 * 1000)) {
      issues.push(backup ? `The last backup is older than 36 hours (${backup.createdAt.toISOString()}).` : 'No backup has run yet.');
    }
    if (calls >= 10 && failed / calls > 0.1) issues.push(`${failed} of ${calls} memory calls failed in the last 24 hours.`);
    if (missingVectors > 0) issues.push(`${missingVectors} fact(s) have no embedding and are found by keyword only.`);
    const p = latency[0];
    return {
      status: issues.length ? 'attention' : 'ok',
      issues,
      facts: active,
      last_retain_at: lastFact?.createdAt.toISOString() ?? null,
      last_backup_at: backup?.createdAt.toISOString() ?? null,
      last_backup_facts: backup?.factCount ?? null,
      last_brief_at: brief?.createdAt.toISOString() ?? null,
      calls_24h: calls,
      failed_24h: failed,
      recall_p50_ms: p?.p50 == null ? null : Math.round(p.p50),
      recall_p95_ms: p?.p95 == null ? null : Math.round(p.p95),
      facts_without_embedding: missingVectors,
    };
  }

  // ---- memory map ----

  /** Facts, the documents they point to and their tags, for the dashboard graph. */
  async map(organizationId: string, projectId: string, viewer: SourceViewer) {
    const facts = await this.prisma.memory.findMany({
      where: { organizationId, projectId, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
      take: 150,
      include: { links: { where: { document: { source: sourceWhere(viewer) } }, include: { document: { select: { id: true, title: true, status: true } } } } },
    });
    const nodes = new Map<string, { id: string; type: 'fact' | 'document' | 'tag'; label: string }>();
    const edges: { from: string; to: string; kind: 'links' | 'tagged' }[] = [];
    for (const f of facts) {
      nodes.set(`m:${f.id}`, { id: `m:${f.id}`, type: 'fact', label: f.content.length > 90 ? `${f.content.slice(0, 87)}...` : f.content });
      for (const t of f.tags) {
        nodes.set(`t:${t}`, { id: `t:${t}`, type: 'tag', label: t });
        edges.push({ from: `m:${f.id}`, to: `t:${t}`, kind: 'tagged' });
      }
      for (const l of f.links) {
        if (l.document.status !== 'ACTIVE') continue;
        nodes.set(`d:${l.document.id}`, { id: `d:${l.document.id}`, type: 'document', label: l.document.title ?? l.document.id });
        edges.push({ from: `m:${f.id}`, to: `d:${l.document.id}`, kind: 'links' });
      }
    }
    const [totalDocs, linkedDocs] = await Promise.all([
      this.prisma.document.count({ where: { organizationId, projectId, status: 'ACTIVE', source: sourceWhere(viewer) } }),
      this.prisma.document.count({ where: { organizationId, projectId, status: 'ACTIVE', source: sourceWhere(viewer), memoryLinks: { some: {} } } }),
    ]);
    return { nodes: [...nodes.values()], edges, documents_total: totalDocs, documents_without_facts: totalDocs - linkedDocs };
  }
}
