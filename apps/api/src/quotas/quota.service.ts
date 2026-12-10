import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { ApiError } from '../common/errors.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type QuotaKind = 'projects' | 'sources' | 'documents' | 'searches_per_month';

export interface QuotaLine {
  /** null means unlimited. */
  limit: number | null;
  used: number;
}

const LABEL: Record<QuotaKind, string> = {
  projects: 'projects',
  sources: 'sources',
  documents: 'indexed documents',
  searches_per_month: 'searches this month',
};

function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * Per-organization limits. Defaults come from configuration (0 = unlimited); a row in organization_quotas
 * overrides any of them for one organization (NULL = default, 0 = unlimited). Reaching a limit answers 403
 * quota_exceeded with the limit and current usage, so clients can tell it from a permission problem.
 */
@Injectable()
export class QuotaService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async limits(organizationId: string): Promise<Record<QuotaKind, number | null>> {
    const row = await this.prisma.organizationQuota.findUnique({ where: { organizationId } });
    const pick = (override: number | null | undefined, fallback: number): number | null => {
      const value = override ?? fallback;
      return value === 0 ? null : value;
    };
    return {
      projects: pick(row?.maxProjects, this.config.QUOTA_MAX_PROJECTS),
      sources: pick(row?.maxSources, this.config.QUOTA_MAX_SOURCES),
      documents: pick(row?.maxDocuments, this.config.QUOTA_MAX_DOCUMENTS),
      searches_per_month: pick(row?.maxSearchesPerMonth, this.config.QUOTA_MAX_SEARCHES_PER_MONTH),
    };
  }

  private async used(organizationId: string, kind: QuotaKind): Promise<number> {
    switch (kind) {
      case 'projects':
        return this.prisma.project.count({ where: { organizationId } });
      case 'sources':
        return this.prisma.dataSource.count({ where: { organizationId } });
      case 'documents':
        return this.prisma.document.count({ where: { organizationId, status: 'ACTIVE' } });
      case 'searches_per_month': {
        const sum = await this.prisma.usageRecord.aggregate({
          where: { organizationId, metric: 'searches', occurredAt: { gte: monthStart() } },
          _sum: { quantity: true },
        });
        return Number(sum._sum.quantity ?? 0n);
      }
    }
  }

  async summary(organizationId: string): Promise<Record<QuotaKind, QuotaLine>> {
    const limits = await this.limits(organizationId);
    const kinds = Object.keys(limits) as QuotaKind[];
    const used = await Promise.all(kinds.map((k) => this.used(organizationId, k)));
    return Object.fromEntries(kinds.map((k, i) => [k, { limit: limits[k], used: used[i]! }])) as Record<
      QuotaKind,
      QuotaLine
    >;
  }

  /** Throws when adding `adding` more would pass the limit. Unlimited kinds cost no query. */
  async assert(organizationId: string, kind: QuotaKind, adding = 1): Promise<void> {
    const limit = (await this.limits(organizationId))[kind];
    if (limit === null) return;
    const used = await this.used(organizationId, kind);
    if (used + adding > limit) {
      throw new ApiError(
        HttpStatus.FORBIDDEN,
        'quota_exceeded',
        `This organization has reached its limit of ${limit} ${LABEL[kind]}`,
        { quota: kind, limit, used },
      );
    }
  }
}
