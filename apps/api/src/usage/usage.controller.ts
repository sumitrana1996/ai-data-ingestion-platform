import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';

const query = z.object({
  project_id: uuid.optional(),
  /** Start of the window, inclusive. Defaults to the first day of the current UTC month. */
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

@Controller('v1/usage')
export class UsageController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
  ) {}

  @Get()
  @RequireScope('usage:read')
  async summary(@CurrentPrincipal() principal: Principal, @Query() raw: unknown) {
    const q = parse(query, raw);
    const project = await this.access.resolve(principal, q.project_id);
    const now = new Date();
    const from = q.from ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows = await this.prisma.usageRecord.groupBy({
      by: ['metric'],
      where: {
        organizationId: project.organizationId,
        projectId: project.id,
        occurredAt: { gte: from, ...(q.to ? { lt: q.to } : {}) },
      },
      _sum: { quantity: true },
    });
    return {
      project_id: project.id,
      from: from.toISOString(),
      to: q.to?.toISOString() ?? null,
      metrics: Object.fromEntries(rows.map((r) => [r.metric, Number(r._sum.quantity ?? 0n)])),
    };
  }
}
