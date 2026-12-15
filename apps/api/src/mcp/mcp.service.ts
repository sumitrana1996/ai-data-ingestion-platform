import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../auth/principal.js';
import type { Scope } from '../auth/scopes.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { briefArgs, forgetArgs, recallArgs, reflectArgs, retainArgs, supersedeArgs, wrapUpArgs } from '../memory/memory-rules.js';
import { MemoryOpsService } from '../memory/memory-ops.service.js';
import { MemoryService } from '../memory/memory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { QuotaService } from '../quotas/quota.service.js';
import { PUBLIC_VIEWER, sourceWhere } from '../sources/source-access.js';
import { SearchService } from '../search/search.service.js';
import { RPC, type JsonRpcRequest, rpcError, rpcResult } from './jsonrpc.js';

export const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** Cap on document text returned by get_document, so one call cannot return an unbounded payload. */
const MAX_DOCUMENT_CHARS = 200_000;

/** Which data an MCP endpoint may see. `sourceId` is set for a per-connector endpoint. */
export interface McpScope {
  principal: Extract<Principal, { kind: 'api_key' }>;
  organizationId: string;
  projectId: string;
  sourceId?: string;
  requestId: string;
  /** True when the server has a chat model configured, which turns on the reflect tool. */
  reflect: boolean;
}

const searchArgs = z.object({
  query: z.string().trim().min(1).max(2000),
  top_k: z.number().int().min(1).max(20).default(5),
  source_id: uuid.optional(),
});
const getDocumentArgs = z.object({ document_id: uuid });
const listDocumentsArgs = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  cursor: uuid.optional(),
  source_id: uuid.optional(),
});
const listSourcesArgs = z.object({});

interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodType;
  /** Only offered on the project-wide endpoint. */
  aggregateOnly?: boolean;
  /** Scopes the API key must hold for the tool to be offered and callable. */
  requires: Scope[];
  /** Only offered when the server has a chat model for reflect. */
  needsReflect?: boolean;
}

const DOC_SCOPES: Scope[] = ['documents:read', 'search:query'];

const TOOLS: ToolDef[] = [
  {
    name: 'search',
    description: 'Hybrid (semantic + keyword) search over the indexed content. Returns the best matching passages with their source.',
    schema: searchArgs,
    requires: DOC_SCOPES,
  },
  {
    name: 'get_document',
    description: 'Fetch the full indexed text of one document by its id (as returned by search or list_documents).',
    schema: getDocumentArgs,
    requires: ['documents:read'],
  },
  {
    name: 'list_documents',
    description: 'List indexed documents, newest first. Pass the returned next_cursor to get the next page.',
    schema: listDocumentsArgs,
    requires: ['documents:read'],
  },
  {
    name: 'list_sources',
    description: 'List the connected sources (connectors) available in this project, with their ids and types.',
    schema: listSourcesArgs,
    aggregateOnly: true,
    requires: ['documents:read'],
  },
  {
    name: 'retain',
    description:
      'Save one short durable fact (2 to 4 sentences) to the shared memory bank. Give it a real context (where it comes from or why it matters), never "general", and tag project facts project:<name>. Never save transcripts. If a retain times out, call recall before retrying: saving the same fact twice returns the existing one.',
    schema: retainArgs,
    aggregateOnly: true,
    requires: ['memory:write'],
  },
  {
    name: 'recall',
    description:
      'Search the shared memory bank for saved facts. Call this before saying something is unknown. Returns facts with their context, tags and who saved them.',
    schema: recallArgs,
    aggregateOnly: true,
    requires: ['memory:read'],
  },
  {
    name: 'forget',
    description: 'Delete a saved fact by its id (from recall). Use it when a fact is wrong or outdated.',
    schema: forgetArgs,
    aggregateOnly: true,
    requires: ['memory:write'],
  },
];

const memoryTools: ToolDef[] = [
  {
    name: 'supersede',
    description:
      'Replace a saved fact with a corrected one (same rules as retain). The old fact is kept as history and no longer recalled. Use it when a fact changed or recall showed a conflict.',
    schema: supersedeArgs,
    aggregateOnly: true,
    requires: ['memory:write'],
  },
  {
    name: 'wrap_up',
    description:
      'At the end of a session, save the one current status fact for a project (what is done, what is next). It replaces the project\'s previous status fact and is tagged status and project:<name>.',
    schema: wrapUpArgs,
    aggregateOnly: true,
    requires: ['memory:write'],
  },
  {
    name: 'get_brief',
    description: 'Read the latest recall brief: where each project stands and what the memory bank learned recently. Good to read at the start of a session.',
    schema: briefArgs,
    aggregateOnly: true,
    requires: ['memory:read'],
  },
  {
    name: 'reflect',
    description:
      'Answer a question by composing several saved facts with a language model. Slow (seconds to minutes): use recall for lookups and reflect only for a composed answer.',
    schema: reflectArgs,
    aggregateOnly: true,
    requires: ['memory:read'],
    needsReflect: true,
  },
];
TOOLS.push(...memoryTools);
/** Tools whose calls are written to the memory access log. */
const MEMORY_TOOLS = new Set(['retain', 'recall', 'forget', 'supersede', 'wrap_up', 'get_brief', 'reflect']);

const holds = (scope: McpScope, t: ToolDef) => t.requires.every((r) => scope.principal.scopes.includes(r));

function toolsFor(scope: McpScope) {
  return TOOLS.filter((t) => holds(scope, t) && !(scope.sourceId && t.aggregateOnly) && (!t.needsReflect || scope.reflect))
    .map((t) => {
      const json = z.toJSONSchema(t.schema, { io: 'input' }) as Record<string, unknown>;
      delete json['$schema'];
      // The per-connector endpoint is already pinned to one source.
      if (scope.sourceId && typeof json['properties'] === 'object' && json['properties']) {
        delete (json['properties'] as Record<string, unknown>)['source_id'];
      }
      return { name: t.name, description: t.description, inputSchema: json };
    });
}

@Injectable()
export class McpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly search: SearchService,
    private readonly quotas: QuotaService,
    private readonly memory: MemoryService,
    private readonly memoryOps: MemoryOpsService,
  ) {}

  /** Handles one JSON-RPC request. Returns null for notifications (nothing to send back). */
  async handle(req: JsonRpcRequest, scope: McpScope, serverName: string) {
    const id = req.id;
    if (id === undefined) return null; // notification, e.g. notifications/initialized
    switch (req.method) {
      case 'initialize': {
        const asked = (req.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const version = (SUPPORTED_PROTOCOLS as readonly unknown[]).includes(asked) ? (asked as string) : SUPPORTED_PROTOCOLS[0];
        return rpcResult(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: serverName, version: '1.0.0' },
          instructions: instructionsFor(scope),
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: toolsFor(scope) });
      case 'tools/call':
        return this.callTool(id, req.params, scope);
      default:
        return rpcError(id, RPC.methodNotFound, `Method not found: ${req.method}`);
    }
  }

  private async callTool(id: string | number, params: unknown, scope: McpScope) {
    const p = params as { name?: unknown; arguments?: unknown } | null;
    const tool = toolsFor(scope).find((t) => t.name === p?.name);
    if (!tool) return rpcError(id, RPC.invalidParams, `Unknown tool: ${String(p?.name)}`);
    const def = TOOLS.find((t) => t.name === tool.name)!;
    const started = Date.now();
    const log = (ok: boolean, resultCount: number, error?: string) => {
      if (!MEMORY_TOOLS.has(tool.name)) return Promise.resolve();
      const raw = p?.arguments as { query?: unknown; question?: unknown } | undefined;
      const text = typeof raw?.query === 'string' ? raw.query : typeof raw?.question === 'string' ? raw.question : null;
      return this.memoryOps.logCall({
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        apiKeyId: scope.principal.apiKeyId,
        tool: tool.name,
        query: text,
        resultCount,
        latencyMs: Date.now() - started,
        ok,
        error,
      });
    };
    const args = def.schema.safeParse(p?.arguments ?? {});
    if (!args.success) {
      const msg = args.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
      await log(false, 0, `Invalid arguments: ${msg}`);
      return rpcResult(id, toolError(`Invalid arguments: ${msg}`));
    }
    try {
      const data = await this.run(tool.name, args.data, scope);
      await log(true, countResults(data));
      return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: false });
    } catch (err) {
      if (err instanceof ApiError) {
        await log(false, 0, err.message);
        return rpcResult(id, toolError(err.message));
      }
      await log(false, 0, 'Internal error');
      throw err;
    }
  }

  private async run(name: string, args: unknown, scope: McpScope): Promise<Record<string, unknown>> {
    switch (name) {
      case 'search':
        return this.runSearch(args as z.infer<typeof searchArgs>, scope);
      case 'get_document':
        return this.runGetDocument(args as z.infer<typeof getDocumentArgs>, scope);
      case 'list_documents':
        return this.runListDocuments(args as z.infer<typeof listDocumentsArgs>, scope);
      case 'retain':
        return this.memory.retain(args as z.infer<typeof retainArgs>, scope);
      case 'recall':
        return this.memory.recall(args as z.infer<typeof recallArgs>, scope);
      case 'forget':
        return this.memory.forget(args as z.infer<typeof forgetArgs>, scope);
      case 'supersede':
        return this.memory.supersede(args as z.infer<typeof supersedeArgs>, scope);
      case 'wrap_up':
        return this.memory.wrapUp(args as z.infer<typeof wrapUpArgs>, scope);
      case 'reflect':
        return this.memory.reflect(args as z.infer<typeof reflectArgs>, scope);
      case 'get_brief': {
        const brief = await this.memoryOps.latestBrief(scope.organizationId, scope.projectId);
        return { date: brief.forDate.toISOString().slice(0, 10), fact_count: brief.factCount, brief: brief.body };
      }
      default:
        return this.runListSources(scope);
    }
  }

  /** The source filter for a call: pinned by the endpoint, or optionally chosen by the caller. */
  private sourceFilter(scope: McpScope, requested?: string): string | undefined {
    return scope.sourceId ?? requested;
  }

  private async runSearch(args: z.infer<typeof searchArgs>, scope: McpScope) {
    await this.quotas.assert(scope.organizationId, 'searches_per_month');
    const sourceId = this.sourceFilter(scope, args.source_id);
    const results = await this.search.search({
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      query: args.query,
      topK: args.top_k,
      viewer: PUBLIC_VIEWER,
      ...(sourceId ? { sourceIds: [sourceId] } : {}),
    });
    await this.prisma.usageRecord.create({
      data: {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        metric: 'searches',
        quantity: 1n,
        idempotencyKey: `search:${scope.requestId}`,
      },
    });
    return { results };
  }

  private async runGetDocument(args: z.infer<typeof getDocumentArgs>, scope: McpScope) {
    const doc = await this.prisma.document.findFirst({
      where: {
        id: args.document_id,
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        status: 'ACTIVE',
        source: sourceWhere(PUBLIC_VIEWER),
        ...(scope.sourceId ? { sourceId: scope.sourceId } : {}),
      },
    });
    if (!doc || !doc.activeVersionId) throw ApiError.notFound('Document');
    const chunks = await this.prisma.chunk.findMany({
      where: { organizationId: scope.organizationId, documentVersionId: doc.activeVersionId },
      orderBy: { ordinal: 'asc' },
      select: { content: true },
    });
    let content = chunks.map((c) => c.content).join('\n\n');
    const truncated = content.length > MAX_DOCUMENT_CHARS;
    if (truncated) content = content.slice(0, MAX_DOCUMENT_CHARS);
    return {
      id: doc.id,
      source_id: doc.sourceId,
      external_id: doc.externalId,
      title: doc.title,
      mime_type: doc.mimeType,
      updated_at: doc.updatedAt.toISOString(),
      content,
      truncated,
    };
  }

  private async runListDocuments(args: z.infer<typeof listDocumentsArgs>, scope: McpScope) {
    const sourceId = this.sourceFilter(scope, args.source_id);
    const docs = await this.prisma.document.findMany({
      where: {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        status: 'ACTIVE',
        source: sourceWhere(PUBLIC_VIEWER),
        ...(sourceId ? { sourceId } : {}),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: args.limit + 1,
      ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    });
    const page = docs.slice(0, args.limit);
    return {
      documents: page.map((d) => ({
        id: d.id,
        source_id: d.sourceId,
        external_id: d.externalId,
        title: d.title,
        mime_type: d.mimeType,
        updated_at: d.updatedAt.toISOString(),
      })),
      next_cursor: docs.length > args.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  private async runListSources(scope: McpScope) {
    const sources = await this.prisma.dataSource.findMany({
      where: { organizationId: scope.organizationId, projectId: scope.projectId, ...sourceWhere(PUBLIC_VIEWER) },
      orderBy: { createdAt: 'asc' },
    });
    return {
      sources: sources.map((s) => ({ id: s.id, name: s.name, type: s.type.toLowerCase(), status: s.status.toLowerCase() })),
    };
  }
}

function instructionsFor(scope: McpScope): string {
  const names = new Set(toolsFor(scope).map((t) => t.name));
  const parts: string[] = [];
  if (names.has('search')) parts.push('Use `search` first, then `get_document` for full text.');
  if (names.has('recall')) parts.push('Use `recall` to look up saved facts before saying something is unknown.');
  if (names.has('get_brief')) parts.push('Read `get_brief` at the start of a session.');
  if (names.has('wrap_up')) parts.push('When the user says "wrap up", call `wrap_up` with one status fact.');
  if (names.has('retain')) parts.push('Use `retain` for one short durable fact with a real context. Never save transcripts.');
  return parts.join(' ') || 'No tools are available for this key.';
}

function countResults(data: Record<string, unknown>): number {
  for (const key of ['memories', 'results', 'documents', 'sources']) {
    const v = data[key];
    if (Array.isArray(v)) return v.length;
  }
  return 1;
}

function toolError(message: string) {
  return { content: [{ type: 'text', text: message }], isError: true };
}
