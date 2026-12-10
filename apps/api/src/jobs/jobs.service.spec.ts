import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service.js';
import type { Principal } from '../auth/principal.js';
import type { Pipeline } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { QuotaService } from '../quotas/quota.service.js';
import { uniqueViolation } from '../testing/prisma-errors.js';
import { JobsService, toJobJson } from './jobs.service.js';

const principal: Principal = { kind: 'api_key', apiKeyId: 'k1', organizationId: 'org1', projectId: 'p1', scopes: [] };
const pipeline = { id: 'pl1', projectId: 'p1' } as Pipeline & { projectId: string };
const job = { id: 'job1', pipelineId: 'pl1' };

function setup(overrides: { findUnique?: unknown[]; create?: unknown; findFirst?: unknown } = {}) {
  const findUnique = vi.fn();
  for (const value of overrides.findUnique ?? [null]) findUnique.mockResolvedValueOnce(value);
  const create =
    overrides.create instanceof Error
      ? vi.fn().mockRejectedValue(overrides.create)
      : vi.fn().mockResolvedValue(overrides.create ?? job);
  const prisma = {
    ingestionJob: { findUnique, create, findFirst: vi.fn().mockResolvedValue(overrides.findFirst ?? null) },
    $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({ ingestionJob: { create } })),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const quotas = { assert: vi.fn().mockResolvedValue(undefined) };
  const service = new JobsService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    quotas as unknown as QuotaService,
  );
  return { service, prisma, audit, create, quotas };
}

describe('JobsService.enqueue', () => {
  it('creates a queued job namespaced to the organization and audits it', async () => {
    const { service, create, audit } = setup();
    await expect(service.enqueue(principal, pipeline, 'MANUAL', 'client-key-1')).resolves.toEqual({ job, created: true });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org1',
        projectId: 'p1',
        pipelineId: 'pl1',
        trigger: 'MANUAL',
        idempotencyKey: 'org1:client-key-1',
      }),
    });
    expect(audit.record).toHaveBeenCalledWith(principal, 'job.enqueue', 'job:job1', { trigger: 'MANUAL' }, expect.anything());
  });

  it('checks the document quota for manual and retry runs but not for test runs', async () => {
    const { service, quotas } = setup();
    await service.enqueue(principal, pipeline, 'MANUAL', undefined);
    await service.enqueue(principal, pipeline, 'RETRY', undefined);
    expect(quotas.assert).toHaveBeenCalledTimes(2);
    expect(quotas.assert).toHaveBeenCalledWith('org1', 'documents');
    await service.enqueue(principal, pipeline, 'TEST', undefined);
    expect(quotas.assert).toHaveBeenCalledTimes(2);
  });

  it('does not queue a job when the quota check refuses', async () => {
    const { service, quotas, create } = setup();
    quotas.assert.mockRejectedValueOnce(new Error('quota'));
    await expect(service.enqueue(principal, pipeline, 'MANUAL', undefined)).rejects.toThrow('quota');
    expect(create).not.toHaveBeenCalled();
  });

  it('generates an idempotency key when the client sends none', async () => {
    const { service, create, prisma } = setup();
    await service.enqueue(principal, pipeline, 'MANUAL', undefined);
    expect(prisma.ingestionJob.findUnique).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![0].data.idempotencyKey).toMatch(/^org1:[0-9a-f-]{36}$/);
  });

  it('returns the original job for a repeated key', async () => {
    const { service, create } = setup({ findUnique: [job] });
    await expect(service.enqueue(principal, pipeline, 'MANUAL', 'k')).resolves.toEqual({ job, created: false });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a key reused for a different pipeline', async () => {
    const { service } = setup({ findUnique: [{ ...job, pipelineId: 'other' }] });
    await expect(service.enqueue(principal, pipeline, 'MANUAL', 'k')).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_key_reused',
    });
  });

  it('reports the active job when the one-active-job index rejects the insert', async () => {
    const { service } = setup({ create: uniqueViolation(), findFirst: { id: 'running-job' } });
    await expect(service.enqueue(principal, pipeline, 'MANUAL', undefined)).rejects.toMatchObject({
      status: 409,
      code: 'job_already_active',
      details: { job_id: 'running-job' },
    });
  });

  it('returns the winner when two requests race with the same key', async () => {
    const { service } = setup({ findUnique: [null, job], create: uniqueViolation() });
    await expect(service.enqueue(principal, pipeline, 'MANUAL', 'k')).resolves.toEqual({ job, created: false });
  });

  it('rethrows unrelated database errors', async () => {
    const { service } = setup({ create: new Error('connection lost') });
    await expect(service.enqueue(principal, pipeline, 'MANUAL', undefined)).rejects.toThrow('connection lost');
  });
});

describe('toJobJson', () => {
  it('renders dates as ISO strings and errors as an object', () => {
    const created = new Date('2026-12-08T00:00:00Z');
    const json = toJobJson({
      id: 'j',
      projectId: 'p',
      pipelineId: 'pl',
      status: 'FAILED',
      trigger: 'MANUAL',
      attempts: 2,
      maxAttempts: 5,
      counters: { failed: 1 },
      errorCode: 'bucket_not_found',
      errorMessage: 'No such bucket',
      createdAt: created,
      startedAt: created,
      finishedAt: null,
    } as unknown as Parameters<typeof toJobJson>[0]);
    expect(json).toMatchObject({
      status: 'FAILED',
      error: { code: 'bucket_not_found', message: 'No such bucket' },
      created_at: '2026-12-08T00:00:00.000Z',
      finished_at: null,
    });
  });
});
