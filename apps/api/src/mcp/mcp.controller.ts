import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentPrincipal } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import type { Scope } from '../auth/scopes.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { RateLimit } from '../common/rate-limit.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { asRequest, isResponse, RPC, rpcError } from './jsonrpc.js';
import { MemoryService } from '../memory/memory.service.js';
import { PUBLIC_VIEWER, sourceWhere } from '../sources/source-access.js';
import { McpService, type McpScope } from './mcp.service.js';

/**
 * Model Context Protocol servers (streamable HTTP, stateless, JSON responses) so external agents can
 * retrieve indexed content and read and write the project's memory bank. Authentication is the platform's API key as a bearer token, checked by the
 * global auth guard; the key's organization and project bound everything these endpoints can see.
 *
 *   POST /v1/mcp                      every source in the key's project
 *   POST /v1/mcp/sources/:sourceId    one connector (data source) only
 */
@Controller('v1/mcp')
export class McpController {
  constructor(
    private readonly access: ProjectAccess,
    private readonly mcp: McpService,
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
  ) {}

  @RateLimit(120)
  @Post()
  async project(@CurrentPrincipal() principal: Principal, @Body() body: unknown, @Req() req: Request, @Res() res: Response) {
    const scope = await this.scope(principal, req);
    await this.respond(body, scope, 'ingest-platform', res);
  }

  @RateLimit(120)
  @Post('sources/:sourceId')
  async source(
    @CurrentPrincipal() principal: Principal,
    @Param('sourceId') sourceId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const scope = await this.scope(principal, req);
    const source = await this.prisma.dataSource.findFirst({
      where: { id: parse(uuid, sourceId), organizationId: scope.organizationId, projectId: scope.projectId, ...sourceWhere(PUBLIC_VIEWER) },
    });
    // Same answer for "does not exist" and "belongs to someone else", so ids cannot be probed.
    if (!source) throw ApiError.notFound('Source');
    await this.respond(body, { ...scope, sourceId: source.id }, `ingest-platform/${source.name}`, res);
  }

  /** This server has no server-initiated messages, so it offers no SSE stream and no sessions. */
  @Get()
  @HttpCode(405)
  noStream(@Res() res: Response) {
    res.setHeader('Allow', 'POST').end();
  }
  @Get('sources/:sourceId')
  @HttpCode(405)
  noSourceStream(@Res() res: Response) {
    res.setHeader('Allow', 'POST').end();
  }
  @Delete()
  @HttpCode(405)
  noSession(@Res() res: Response) {
    res.setHeader('Allow', 'POST').end();
  }

  private async scope(principal: Principal, req: Request): Promise<McpScope> {
    if (principal.kind !== 'api_key') {
      throw ApiError.forbidden('The MCP endpoints accept API keys only');
    }
    // Document tools need documents:read and search:query; memory tools need memory:read or memory:write.
    // Which tools a key gets is decided per tool; here a key must hold at least one useful set.
    const has = (s: Scope) => principal.scopes.includes(s);
    if (!has('memory:read') && !has('memory:write')) {
      if (!has('search:query')) throw ApiError.forbidden('Missing required scope: search:query');
      if (!has('documents:read')) throw ApiError.forbidden('Missing required scope: documents:read');
    }
    // Re-checked against the database: the key's project must still exist in the key's organization.
    const project = await this.access.get(principal, principal.projectId);
    return { principal, organizationId: project.organizationId, projectId: project.id, requestId: getRequestId(req), reflect: this.memory.reflectEnabled };
  }

  private async respond(body: unknown, scope: McpScope, serverName: string, res: Response) {
    if (isResponse(body)) {
      res.status(202).end();
      return;
    }
    const request = asRequest(body);
    if (!request) {
      res.status(400).json(rpcError(null, RPC.invalidRequest, 'Expected a single JSON-RPC 2.0 request or notification'));
      return;
    }
    const reply = await this.mcp.handle(request, scope, serverName);
    if (reply === null) {
      res.status(202).end();
      return;
    }
    res.status(200).json(reply);
  }
}
