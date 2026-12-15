import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { sourceWhere, viewerOf } from '../sources/source-access.js';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { generateApiKey } from '../api-keys/api-key-secret.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { MemoryHygieneService, resolveBody } from './memory-hygiene.service.js';
import { MemoryOpsService } from './memory-ops.service.js';
import { MemoryService, type ImportRecord, type MemoryCtx } from './memory.service.js';

const listQuery = z.object({
  status: z.enum(['ACTIVE', 'SUPERSEDED', 'DELETED']).default('ACTIVE'),
  tag: z.string().trim().min(1).max(50).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: uuid.optional(),
});
const logQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  problems: z.enum(['true', 'false']).default('false'),
});
const agentPatch = z.object({ name: z.string().trim().min(1).max(100).optional(), machine: z.string().trim().max(100).nullable().optional() });
const agentCreate = z.object({
  name: z.string().trim().min(1).max(100),
  machine: z.string().trim().max(100).optional(),
  can_write: z.boolean().default(true),
});
const importLine = z.object({
  type: z.literal('memory'),
  content: z.string().min(1).max(2000),
  context: z.string().min(1).max(200),
  tags: z.array(z.string().max(50)).max(20).default([]),
  status: z.enum(['ACTIVE', 'SUPERSEDED', 'DELETED']).default('ACTIVE'),
  created_by: z.string().max(100).default('import'),
  created_at: z.coerce.date().default(() => new Date()),
  document_ids: z.array(uuid).max(20).default([]),
});
const draftBody = z.object({
  sources: z
    .array(z.object({ name: z.string().trim().min(1).max(80), text: z.string().min(1).max(1_000_000) }))
    .min(1)
    .max(10),
  tags: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9:_./-]{0,49}$/)).max(5).default([]),
});
const commitBody = z.object({ facts: z.array(z.unknown()).min(1).max(300) });
const hygieneQuery = z.object({ stale_days: z.coerce.number().int().min(7).max(3650).default(180) });
const importBody = z.object({ ndjson: z.string().min(1).max(5_000_000) });

/** Dashboard and API access to a project's memory bank, agents, access log and operations. */
@Controller('v1/projects/:projectId/memory')
export class MemoryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly memory: MemoryService,
    private readonly ops: MemoryOpsService,
    private readonly hygiene: MemoryHygieneService,
    private readonly audit: AuditService,
  ) {}

  private async ctx(principal: Principal, projectId: string): Promise<MemoryCtx> {
    const project = await this.access.get(principal, parse(uuid, projectId));
    return { principal, organizationId: project.organizationId, projectId: project.id };
  }

  @Get()
  @RequireScope('memory:read')
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Query() query: unknown) {
    const c = await this.ctx(principal, projectId);
    const q = parse(listQuery, query);
    const where: Prisma.MemoryWhereInput = {
      organizationId: c.organizationId,
      projectId: c.projectId,
      status: q.status,
      ...(q.tag ? { tags: { has: q.tag.toLowerCase() } } : {}),
      ...(q.q ? { OR: [{ content: { contains: q.q, mode: 'insensitive' } }, { context: { contains: q.q, mode: 'insensitive' } }] } : {}),
    };
    const rows = await this.prisma.memory.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      include: { links: { where: { document: { source: sourceWhere(viewerOf(principal)) } }, include: { document: { select: { id: true, title: true } } } } },
    });
    const page = rows.slice(0, q.limit);
    return {
      data: page.map((m) => ({
        id: m.id,
        content: m.content,
        context: m.context,
        tags: m.tags,
        status: m.status,
        saved_by: m.createdBy,
        created_at: m.createdAt.toISOString(),
        supersedes_id: m.supersedesId,
        documents: m.links.map((l) => ({ id: l.document.id, title: l.document.title })),
      })),
      next_cursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  @Delete('facts/:memoryId')
  @RequireScope('memory:write')
  async forget(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Param('memoryId') memoryId: string) {
    return this.memory.forget({ memory_id: parse(uuid, memoryId) }, await this.ctx(principal, projectId));
  }

  /** Duplicate, contradicting and stale facts for a person to review. Reads only. */
  @Get('hygiene')
  @RequireScope('memory:read')
  async hygieneReport(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Query() query: unknown) {
    const c = await this.ctx(principal, projectId);
    return this.hygiene.report(c, parse(hygieneQuery, query).stale_days);
  }

  /** Applies a review decision: keep one fact, merge two into one, or keep both as they are. */
  @Post('hygiene/resolve')
  @HttpCode(200)
  @RequireScope('memory:write')
  async hygieneResolve(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const c = await this.ctx(principal, projectId);
    return this.hygiene.resolve(parse(resolveBody, body), c);
  }

  @Get('map')
  @RequireScope('memory:read')
  async map(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    return this.ops.map(c.organizationId, c.projectId, viewerOf(principal));
  }

  @Get('health')
  @RequireScope('memory:read')
  async health(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    return this.ops.health(c.organizationId, c.projectId);
  }

  @Get('brief')
  @RequireScope('memory:read')
  async brief(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    const b = await this.ops.latestBrief(c.organizationId, c.projectId);
    return { date: b.forDate.toISOString().slice(0, 10), fact_count: b.factCount, body: b.body, created_at: b.createdAt.toISOString() };
  }

  /** Runs today's backup and brief now, for this project only. */
  @Post('jobs/run')
  @HttpCode(200)
  @RequireScope('projects:write')
  async runNow(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    const backup = await this.ops.backup(c.organizationId, c.projectId);
    await this.ops.generateBrief(c.organizationId, c.projectId);
    await this.audit.record(principal, 'memory.backup', `project:${c.projectId}`, { facts: backup.facts });
    return { backup, brief: 'generated' };
  }

  @Get('export')
  @RequireScope('memory:read')
  @Header('Content-Type', 'application/x-ndjson')
  async export(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    return (await this.ops.exportNdjson(c.organizationId, c.projectId)).body;
  }

  /** Restores facts from an export. Facts that are already active are skipped, so it is safe to run twice. */
  @Post('import')
  @HttpCode(200)
  @RequireScope('memory:write')
  async import(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const c = await this.ctx(principal, projectId);
    const { ndjson } = parse(importBody, body);
    const lines = ndjson.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length > 5000) throw ApiError.badRequest('At most 5000 facts per import');
    const records: ImportRecord[] = lines.map((line, i) => {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        throw ApiError.badRequest(`Line ${i + 1} is not valid JSON`);
      }
      const r = importLine.safeParse(json);
      if (!r.success) throw ApiError.badRequest(`Line ${i + 1}: ${r.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
      return r.data;
    });
    const result = await this.memory.importFacts(records, c);
    await this.audit.record(principal, 'memory.import', `project:${c.projectId}`, result);
    return result;
  }

  /** Step 1 of importing exports from other AI apps: draft facts for review. Saves nothing. */
  @Post('import/drafts')
  @HttpCode(200)
  @RequireScope('memory:write')
  async importDrafts(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const c = await this.ctx(principal, projectId);
    const input = parse(draftBody, body);
    return this.memory.draftImport(input.sources, input.tags, c);
  }

  /** Step 2: save the facts the person approved. Each fact still passes the normal rules. */
  @Post('import/commit')
  @HttpCode(200)
  @RequireScope('memory:write')
  async importCommit(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const c = await this.ctx(principal, projectId);
    const input = parse(commitBody, body);
    const results = await this.memory.commitImport(input.facts, c);
    return { results, created: results.filter((r) => r.status === 'created').length };
  }

  /** Which agent asked what: an admin view, since queries can reveal what teammates are working on. */
  @Get('access-log')
  @RequireScope('keys:write')
  async accessLog(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Query() query: unknown) {
    const c = await this.ctx(principal, projectId);
    const q = parse(logQuery, query);
    const rows = await this.prisma.memoryAccessLog.findMany({
      where: {
        organizationId: c.organizationId,
        projectId: c.projectId,
        ...(q.problems === 'true' ? { OR: [{ ok: false }, { latencyMs: { gte: 2000 } }] } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: q.limit,
    });
    return {
      data: rows.map((r) => ({
        id: r.id,
        agent: r.agentName,
        tool: r.tool,
        query: r.query,
        result_count: r.resultCount,
        latency_ms: r.latencyMs,
        ok: r.ok,
        error: r.error,
        created_at: r.createdAt.toISOString(),
      })),
    };
  }

  @Get('agents')
  @RequireScope('keys:write')
  async agents(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const c = await this.ctx(principal, projectId);
    const agents = await this.prisma.agent.findMany({
      where: { organizationId: c.organizationId, projectId: c.projectId },
      include: { apiKey: true },
      orderBy: { createdAt: 'asc' },
    });
    const counts = await this.prisma.memory.groupBy({
      by: ['createdBy'],
      where: { organizationId: c.organizationId, projectId: c.projectId, status: 'ACTIVE' },
      _count: true,
    });
    const byActor = new Map(counts.map((x) => [x.createdBy, x._count]));
    return {
      data: agents.map((a) => ({
        id: a.id,
        name: a.name,
        machine: a.machine,
        key_prefix: a.apiKey.prefix,
        key_revoked: a.apiKey.revokedAt !== null,
        can_write: a.apiKey.scopes.includes('memory:write'),
        can_read: a.apiKey.scopes.includes('memory:read'),
        facts_saved: byActor.get(`api_key:${a.apiKeyId}`) ?? 0,
        last_seen_at: a.lastSeenAt?.toISOString() ?? null,
      })),
    };
  }

  /** Creates an agent: an API key with the memory scopes, plus its registry entry. The key is shown once. */
  @Post('agents')
  @HttpCode(201)
  @UserOnly()
  @RequireScope('keys:write')
  async createAgent(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const c = await this.ctx(principal, projectId);
    const input = parse(agentCreate, body);
    const secret = generateApiKey();
    const scopes = input.can_write ? ['memory:read', 'memory:write', 'documents:read', 'search:query'] : ['memory:read', 'documents:read', 'search:query'];
    const agent = await this.prisma.$transaction(async (tx) => {
      const key = await tx.apiKey.create({
        data: { organizationId: c.organizationId, projectId: c.projectId, name: input.name, prefix: secret.prefix, keyHash: secret.hash, scopes },
      });
      const created = await tx.agent.create({
        data: { organizationId: c.organizationId, projectId: c.projectId, apiKeyId: key.id, name: input.name, machine: input.machine ?? null },
      });
      await this.audit.record(principal, 'agent.create', `agent:${created.id}`, { scopes }, tx);
      return created;
    });
    return { id: agent.id, name: agent.name, machine: agent.machine, can_write: input.can_write, key: secret.key };
  }

  @Patch('agents/:agentId')
  @UserOnly()
  @RequireScope('keys:write')
  async updateAgent(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') projectId: string,
    @Param('agentId') agentId: string,
    @Body() body: unknown,
  ) {
    const c = await this.ctx(principal, projectId);
    const input = parse(agentPatch, body);
    const result = await this.prisma.agent.updateMany({
      where: { id: parse(uuid, agentId), organizationId: c.organizationId, projectId: c.projectId },
      data: { ...(input.name ? { name: input.name } : {}), ...(input.machine !== undefined ? { machine: input.machine || null } : {}) },
    });
    if (result.count === 0) throw ApiError.notFound('Agent');
    return { id: agentId, ...input };
  }
}
