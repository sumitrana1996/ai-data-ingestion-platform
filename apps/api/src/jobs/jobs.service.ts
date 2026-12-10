import { QuotaService } from '../quotas/quota.service.js';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { Prisma, type IngestionJob, type JobTrigger, type Pipeline } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';

export const ACTIVE_STATUSES = ['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING'] as const;
export const RETRYABLE_STATUSES = ['FAILED', 'PARTIAL', 'CANCELLED'] as const;

export function toJobJson(j: IngestionJob) {
  return {
    id: j.id,
    project_id: j.projectId,
    pipeline_id: j.pipelineId,
    status: j.status,
    trigger: j.trigger,
    attempts: j.attempts,
    max_attempts: j.maxAttempts,
    counters: j.counters,
    connector_version: j.connectorVersion,
    error: j.errorCode ? { code: j.errorCode, message: j.errorMessage } : null,
    created_at: j.createdAt.toISOString(),
    started_at: j.startedAt?.toISOString() ?? null,
    finished_at: j.finishedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class JobsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly quotas: QuotaService,
  ) {}

  /**
   * Queues a run of a pipeline. Workers pick it up from the table; the API never
   * runs ingestion itself.
   *
   * - The same Idempotency-Key from the same organization returns the original job.
   * - A pipeline with an unfinished job rejects a new one (409), enforced by a
   *   partial unique index so two concurrent requests cannot both succeed.
   */
  async enqueue(
    principal: Principal,
    pipeline: Pipeline & { projectId: string },
    trigger: JobTrigger,
    clientKey: string | undefined,
  ): Promise<{ job: IngestionJob; created: boolean }> {
    // A full index blocks new manual syncs. Test runs never index, and scheduled runs are checked by the worker.
    if (trigger === 'MANUAL' || trigger === 'RETRY') {
      await this.quotas.assert(principal.organizationId, 'documents');
    }
    // Namespaced by organization so one tenant's key can never match another's job.
    const idempotencyKey = `${principal.organizationId}:${clientKey ?? randomUUID()}`;
    if (clientKey) {
      const existing = await this.prisma.ingestionJob.findUnique({ where: { idempotencyKey } });
      if (existing) {
        if (existing.pipelineId !== pipeline.id) {
          throw ApiError.conflict('idempotency_key_reused', 'This Idempotency-Key was used for a different request');
        }
        return { job: existing, created: false };
      }
    }
    try {
      const job = await this.prisma.$transaction(async (tx) => {
        const created = await tx.ingestionJob.create({
          data: {
            organizationId: principal.organizationId,
            projectId: pipeline.projectId,
            pipelineId: pipeline.id,
            trigger,
            idempotencyKey,
          },
        });
        await this.audit.record(principal, 'job.enqueue', `job:${created.id}`, { trigger }, tx);
        return created;
      });
      return { job, created: true };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const active = await this.prisma.ingestionJob.findFirst({
          where: { pipelineId: pipeline.id, status: { in: [...ACTIVE_STATUSES] } },
        });
        if (active) {
          throw ApiError.conflict('job_already_active', 'This source already has a sync queued or running', {
            job_id: active.id,
          });
        }
        // Lost a race on the same Idempotency-Key: return the winner's job.
        const existing = clientKey && (await this.prisma.ingestionJob.findUnique({ where: { idempotencyKey } }));
        if (existing) return { job: existing, created: false };
      }
      throw err;
    }
  }
}
