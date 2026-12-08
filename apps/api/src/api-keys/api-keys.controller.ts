import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { DEFAULT_API_KEY_SCOPES, SCOPES } from '../auth/scopes.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import type { ApiKey } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { generateApiKey } from './api-key-secret.js';

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(SCOPES)).min(1).optional(),
  expires_at: z.coerce.date().optional(),
});

function toKeyJson(k: ApiKey) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    scopes: k.scopes,
    project_id: k.projectId,
    created_at: k.createdAt.toISOString(),
    last_used_at: k.lastUsedAt?.toISOString() ?? null,
    expires_at: k.expiresAt?.toISOString() ?? null,
    revoked_at: k.revokedAt?.toISOString() ?? null,
  };
}

/** Keys are managed from the dashboard only; a key can never mint another key. */
@Controller('v1/projects/:projectId/api-keys')
@UserOnly()
export class ApiKeysController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @HttpCode(201)
  @RequireScope('keys:write')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') projectId: string,
    @Body() body: unknown,
  ) {
    const project = await this.access.get(principal, parse(uuid, projectId));
    const input = parse(createBody, body);
    if (input.expires_at && input.expires_at <= new Date()) {
      throw ApiError.badRequest('expires_at must be in the future');
    }
    const secret = generateApiKey();
    const key = await this.prisma.$transaction(async (tx) => {
      const created = await tx.apiKey.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          name: input.name,
          prefix: secret.prefix,
          keyHash: secret.hash,
          scopes: input.scopes ?? DEFAULT_API_KEY_SCOPES,
          expiresAt: input.expires_at,
        },
      });
      await this.audit.record(principal, 'api_key.create', `api_key:${created.id}`, { scopes: created.scopes }, tx);
      return created;
    });
    // The only time the full key is ever returned.
    return { ...toKeyJson(key), key: secret.key };
  }

  @Get()
  @RequireScope('keys:write')
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    const project = await this.access.get(principal, parse(uuid, projectId));
    const keys = await this.prisma.apiKey.findMany({
      where: { projectId: project.id, organizationId: project.organizationId },
      orderBy: { createdAt: 'desc' },
    });
    return { data: keys.map(toKeyJson) };
  }

  @Delete(':keyId')
  @RequireScope('keys:write')
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') projectId: string,
    @Param('keyId') keyId: string,
  ) {
    const project = await this.access.get(principal, parse(uuid, projectId));
    const result = await this.prisma.apiKey.updateMany({
      where: { id: parse(uuid, keyId), projectId: project.id, organizationId: project.organizationId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw ApiError.notFound('API key');
    await this.audit.record(principal, 'api_key.revoke', `api_key:${keyId}`);
    const key = await this.prisma.apiKey.findUniqueOrThrow({ where: { id: keyId } });
    return toKeyJson(key);
  }
}
