import { Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { sourceWhere, viewerOf } from '../sources/source-access.js';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { ACTIVE_STATUSES, JobsService, RETRYABLE_STATUSES, toJobJson } from './jobs.service.js';

const listQuery = z.object({
  project_id: uuid.optional(),
  source_id: uuid.optional(),
  status: z
    .enum(['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  /** ID of the last job on the previous page. */
  cursor: uuid.optional(),
});

@Controller('v1/jobs')
export class JobsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly jobs: JobsService,
  ) {}

  @Get()
  @RequireScope('jobs:read')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: unknown) {
    const q = parse(listQuery, query);
    if (principal.kind === 'api_key' && q.project_id && q.project_id !== principal.projectId) {
      return { data: [], next_cursor: null };
    }
    const jobs = await this.prisma.ingestionJob.findMany({
      where: {
        ...this.access.scope(principal),
        ...(q.project_id ? { projectId: q.project_id } : {}),
        pipeline: { source: sourceWhere(viewerOf(principal)), ...(q.source_id ? { sourceId: q.source_id } : {}) },
        ...(q.status ? { status: q.status } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = jobs.slice(0, q.limit);
    return {
      data: page.map(toJobJson),
      next_cursor: jobs.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  @Get(':jobId')
  @RequireScope('jobs:read')
  async get(@CurrentPrincipal() principal: Principal, @Param('jobId') jobId: string) {
    return toJobJson(await this.load(principal, jobId));
  }

  /** Re-runs a finished job that did not fully succeed. Creates a new job. */
  @Post(':jobId/retry')
  @RequireScope('jobs:write')
  async retry(
    @CurrentPrincipal() principal: Principal,
    @Param('jobId') jobId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const job = await this.load(principal, jobId);
    if (!(RETRYABLE_STATUSES as readonly string[]).includes(job.status)) {
      throw ApiError.conflict('job_not_retryable', `A ${job.status} job cannot be retried`);
    }
    if (job.trigger === 'TEST') {
      throw ApiError.conflict('job_not_retryable', 'A connection test cannot be retried; run the test again from the source');
    }
    const pipeline = await this.prisma.pipeline.findUniqueOrThrow({ where: { id: job.pipelineId } });
    const result = await this.jobs.enqueue(principal, { ...pipeline, projectId: job.projectId }, 'RETRY', idempotencyKey);
    res.status(result.created ? 202 : 200);
    return toJobJson(result.job);
  }

  /** Queued jobs stop at once; running jobs stop at the worker's next stage boundary. */
  @Post(':jobId/cancel')
  @HttpCode(200)
  @RequireScope('jobs:write')
  async cancel(@CurrentPrincipal() principal: Principal, @Param('jobId') jobId: string) {
    const job = await this.load(principal, jobId);
    const result = await this.prisma.ingestionJob.updateMany({
      where: { id: job.id, status: { in: [...ACTIVE_STATUSES] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), leaseOwner: null, leaseUntil: null },
    });
    if (result.count === 0) throw ApiError.conflict('job_not_active', `A ${job.status} job cannot be cancelled`);
    return toJobJson(await this.load(principal, jobId));
  }

  private async load(principal: Principal, jobId: string) {
    const job = await this.prisma.ingestionJob.findFirst({
      where: {
        id: parse(uuid, jobId),
        ...this.access.scope(principal),
        pipeline: { source: sourceWhere(viewerOf(principal)) },
      },
    });
    if (!job) throw ApiError.notFound('Job');
    return job;
  }
}
