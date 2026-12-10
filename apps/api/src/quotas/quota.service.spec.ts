import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { QuotaService } from './quota.service.js';

function setup(opts: {
  defaults?: Partial<Record<'PROJECTS' | 'SOURCES' | 'DOCUMENTS' | 'SEARCHES_PER_MONTH', number>>;
  override?: Record<string, number | null> | null;
  counts?: { projects?: number; sources?: number; documents?: number; searches?: bigint };
}) {
  const d = opts.defaults ?? {};
  const config = {
    QUOTA_MAX_PROJECTS: d.PROJECTS ?? 0,
    QUOTA_MAX_SOURCES: d.SOURCES ?? 0,
    QUOTA_MAX_DOCUMENTS: d.DOCUMENTS ?? 0,
    QUOTA_MAX_SEARCHES_PER_MONTH: d.SEARCHES_PER_MONTH ?? 0,
  } as AppConfig;
  const c = opts.counts ?? {};
  const prisma = {
    organizationQuota: { findUnique: vi.fn().mockResolvedValue(opts.override ?? null) },
    project: { count: vi.fn().mockResolvedValue(c.projects ?? 0) },
    dataSource: { count: vi.fn().mockResolvedValue(c.sources ?? 0) },
    document: { count: vi.fn().mockResolvedValue(c.documents ?? 0) },
    usageRecord: { aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: c.searches ?? null } }) },
  };
  return { service: new QuotaService(prisma as unknown as PrismaService, config), prisma };
}

describe('QuotaService', () => {
  it('treats 0 as unlimited and skips the usage query', async () => {
    const { service, prisma } = setup({});
    expect(await service.limits('o')).toEqual({ projects: null, sources: null, documents: null, searches_per_month: null });
    await service.assert('o', 'projects');
    expect(prisma.project.count).not.toHaveBeenCalled();
  });

  it('allows up to the limit and refuses the next one with the numbers', async () => {
    const { service } = setup({ defaults: { PROJECTS: 3 }, counts: { projects: 2 } });
    await expect(service.assert('o', 'projects')).resolves.toBeUndefined();
    const full = setup({ defaults: { PROJECTS: 3 }, counts: { projects: 3 } }).service;
    await expect(full.assert('o', 'projects')).rejects.toMatchObject({
      status: 403,
      code: 'quota_exceeded',
      details: { quota: 'projects', limit: 3, used: 3 },
    });
  });

  it('lets an organization override the defaults, including back to unlimited', async () => {
    const raised = setup({ defaults: { SOURCES: 1 }, override: { maxSources: 5 }, counts: { sources: 3 } }).service;
    await expect(raised.assert('o', 'sources')).resolves.toBeUndefined();
    const unlimited = setup({ defaults: { SOURCES: 1 }, override: { maxSources: 0 }, counts: { sources: 99 } }).service;
    await expect(unlimited.assert('o', 'sources')).resolves.toBeUndefined();
    const lowered = setup({ defaults: { SOURCES: 10 }, override: { maxSources: 2 }, counts: { sources: 2 } }).service;
    await expect(lowered.assert('o', 'sources')).rejects.toMatchObject({ code: 'quota_exceeded' });
  });

  it('falls back to the default for kinds the override leaves null', async () => {
    const { service } = setup({ defaults: { DOCUMENTS: 7 }, override: { maxDocuments: null, maxSources: 4 } });
    expect(await service.limits('o')).toMatchObject({ documents: 7, sources: 4 });
  });

  it('counts this month searches from usage records', async () => {
    const { service, prisma } = setup({ defaults: { SEARCHES_PER_MONTH: 100 }, counts: { searches: 42n } });
    expect((await service.summary('o')).searches_per_month).toEqual({ limit: 100, used: 42 });
    const where = prisma.usageRecord.aggregate.mock.calls[0]![0].where;
    expect(where).toMatchObject({ organizationId: 'o', metric: 'searches' });
    expect(where.occurredAt.gte.getUTCDate()).toBe(1);
  });

  it('summarises every kind with its usage', async () => {
    const { service } = setup({
      defaults: { PROJECTS: 5, DOCUMENTS: 1000 },
      counts: { projects: 1, sources: 2, documents: 30 },
    });
    expect(await service.summary('o')).toEqual({
      projects: { limit: 5, used: 1 },
      sources: { limit: null, used: 2 },
      documents: { limit: 1000, used: 30 },
      searches_per_month: { limit: null, used: 0 },
    });
  });
});
