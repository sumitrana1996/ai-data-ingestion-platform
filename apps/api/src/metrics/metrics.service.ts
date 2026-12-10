import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { PrismaService } from '../prisma/prisma.service.js';

export const ACTIVE_JOB_STATUSES = ['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING'] as const;
export const RUNNING_JOB_STATUSES = ['RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING'] as const;
export const FINISHED_JOB_STATUSES = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'] as const;

/**
 * Prometheus metrics. Job and queue numbers are read from the database when scraped, so they describe the
 * whole system whichever API instance answers and need nothing from the worker. Request timings are kept in
 * this process; Prometheus adds them up across instances.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  private readonly requests: Histogram<'method' | 'route' | 'status_class'>;
  private readonly jobsActive: Gauge<'status'>;
  private readonly oldestQueued: Gauge;
  private readonly staleLeases: Gauge;
  private readonly finished: Gauge<'status'>;
  private readonly pausedSources: Gauge;
  private readonly collectErrors: Counter;

  constructor(private readonly prisma: PrismaService) {
    const registers = [this.registry];
    collectDefaultMetrics({ register: this.registry });
    this.requests = new Histogram({
      name: 'ingest_http_request_duration_seconds',
      help: 'API request duration by route pattern and status class',
      labelNames: ['method', 'route', 'status_class'],
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers,
    });
    this.jobsActive = new Gauge({
      name: 'ingest_jobs_active',
      help: 'Jobs that are queued or in progress, by status',
      labelNames: ['status'],
      registers,
    });
    this.oldestQueued = new Gauge({
      name: 'ingest_oldest_queued_job_age_seconds',
      help: 'How long the longest-waiting job that is ready to run has been waiting; 0 when nothing waits',
      registers,
    });
    this.staleLeases = new Gauge({
      name: 'ingest_jobs_stale_leases',
      help: 'In-progress jobs whose worker stopped renewing the lease; non-zero for long means workers are down',
      registers,
    });
    this.finished = new Gauge({
      name: 'ingest_jobs_finished_last_hour',
      help: 'Jobs that finished in the last hour, by final status',
      labelNames: ['status'],
      registers,
    });
    this.pausedSources = new Gauge({
      name: 'ingest_sources_paused',
      help: 'Sources paused because their credentials stopped working',
      registers,
    });
    this.collectErrors = new Counter({
      name: 'ingest_metrics_collect_errors_total',
      help: 'Times the database could not be read while collecting metrics',
      registers,
    });
  }

  observeRequest(method: string, route: string, status: number, seconds: number): void {
    this.requests.observe({ method, route, status_class: `${Math.floor(status / 100)}xx` }, seconds);
  }

  /**
   * Reads the database numbers. Each group is independent: if one query fails its gauges keep their last
   * values and the failure is counted, so a database problem never takes the metrics endpoint down.
   */
  private async refresh(): Promise<void> {
    const db = this.prisma;
    const attempt = async (fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
      } catch {
        this.collectErrors.inc();
      }
    };
    await Promise.all([
      attempt(async () => {
        const rows = await db.ingestionJob.groupBy({
          by: ['status'],
          where: { status: { in: [...ACTIVE_JOB_STATUSES] } },
          _count: { _all: true },
        });
        for (const status of ACTIVE_JOB_STATUSES) this.jobsActive.set({ status }, 0);
        for (const r of rows) this.jobsActive.set({ status: r.status }, r._count._all);
      }),
      attempt(async () => {
        const now = new Date();
        const oldest = await db.ingestionJob.findFirst({
          where: { status: 'QUEUED', runAfter: { lte: now } },
          orderBy: { runAfter: 'asc' },
          select: { runAfter: true },
        });
        this.oldestQueued.set(oldest ? Math.max(0, (now.getTime() - oldest.runAfter.getTime()) / 1000) : 0);
      }),
      attempt(async () => {
        this.staleLeases.set(
          await db.ingestionJob.count({
            where: { status: { in: [...RUNNING_JOB_STATUSES] }, leaseUntil: { lt: new Date() } },
          }),
        );
      }),
      attempt(async () => {
        const rows = await db.ingestionJob.groupBy({
          by: ['status'],
          where: { status: { in: [...FINISHED_JOB_STATUSES] }, finishedAt: { gte: new Date(Date.now() - 3_600_000) } },
          _count: { _all: true },
        });
        for (const status of FINISHED_JOB_STATUSES) this.finished.set({ status }, 0);
        for (const r of rows) this.finished.set({ status: r.status }, r._count._all);
      }),
      attempt(async () => {
        this.pausedSources.set(await db.dataSource.count({ where: { status: 'PAUSED' } }));
      }),
    ]);
  }

  async render(): Promise<string> {
    await this.refresh();
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
