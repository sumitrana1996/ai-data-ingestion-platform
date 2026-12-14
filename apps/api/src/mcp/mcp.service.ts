import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { QuotaService } from '../quotas/quota.service.js';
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
}

const TOOLS: ToolDef[] = [
  {
    name: 'search',
    description: 'Hybrid (semantic + keyword) search over the indexed content. Returns the best matching passages with their source.',
    schema: searchArgs,
  },
  {
    name: 'get_document',
    description: 'Fetch the full indexed text of one document by its id (as returned by search or list_documents).',
    schema: getDocumentArgs,
  },
  {
    name: 'list_documents',
    description: 'List indexed documents, newest first. Pass the returned next_cursor to get the next page.',
    schema: listDocumentsArgs,
  },
  {
    name: 'list_sources',
    description: 'List the connected sources (connectors) available in this project, with their ids and types.',
    schema: listSourcesArgs,
    aggregateOnly: true,
  },
];

function toolsFor(scope: McpScope) {
  return TOOLS.filter((t) => !(scope.sourceId && t.aggregateOnly))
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
          instructions: 'Read-only access to indexed content. Use `search` first, then `get_document` for full text.',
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
    const args = def.schema.safeParse(p?.arguments ?? {});
    if (!args.success) {
      const msg = args.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
      return rpcResult(id, toolError(`Invalid arguments: ${msg}`));
    }
    try {
      const data = await this.run(tool.name, args.data, scope);
      return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: false });
    } catch (err) {
      if (err instanceof ApiError) return rpcResult(id, toolError(err.message));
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
      where: { organizationId: scope.organizationId, projectId: scope.projectId },
      orderBy: { createdAt: 'asc' },
    });
    return {
      sources: sources.map((s) => ({ id: s.id, name: s.name, type: s.type.toLowerCase(), status: s.status.toLowerCase() })),
    };
  }
}

function toolError(message: string) {
  return { content: [{ type: 'text', text: message }], isError: true };
}
