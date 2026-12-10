import { QuotaService } from '../quotas/quota.service.js';
import { RateLimit } from '../common/rate-limit.js';
import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { SearchService } from './search.service.js';

const body = z.object({
  query: z.string().trim().min(1).max(2000),
  top_k: z.number().int().min(1).max(20).default(5),
  project_id: uuid.optional(),
  filters: z
    .object({
      source_ids: z.array(uuid).max(20).optional(),
      source_types: z.array(z.enum(['upload', 's3', 'postgres', 'rest', 'mysql', 'notion', 'confluence', 'google_drive', 'slack', 'github'])).max(10).optional(),
    })
    .optional(),
});

@Controller('v1/search')
export class SearchController {
  constructor(
    private readonly access: ProjectAccess,
    private readonly search: SearchService,
    private readonly prisma: PrismaService,
    private readonly quotas: QuotaService,
  ) {}

  @RateLimit(120)
  @Post()
  @HttpCode(200)
  @RequireScope('search:query')
  async query(@CurrentPrincipal() principal: Principal, @Body() raw: unknown, @Req() req: Request) {
    const input = parse(body, raw);
    const project = await this.access.resolve(principal, input.project_id);
    await this.quotas.assert(project.organizationId, 'searches_per_month');
    const results = await this.search.search({
      organizationId: project.organizationId,
      projectId: project.id,
      query: input.query,
      topK: input.top_k,
      sourceIds: input.filters?.source_ids,
      sourceTypes: input.filters?.source_types?.map((t) => ({ upload: 'UPLOAD', s3: 'S3', postgres: 'POSTGRES', rest: 'REST', mysql: 'MYSQL', notion: 'NOTION', confluence: 'CONFLUENCE', google_drive: 'GOOGLE_DRIVE', slack: 'SLACK', github: 'GITHUB' } as const)[t]),
    });
    await this.prisma.usageRecord.create({
      data: {
        organizationId: project.organizationId,
        projectId: project.id,
        metric: 'searches',
        quantity: 1n,
        idempotencyKey: `search:${getRequestId(req)}`,
      },
    });
    return { request_id: getRequestId(req), results };
  }
}
