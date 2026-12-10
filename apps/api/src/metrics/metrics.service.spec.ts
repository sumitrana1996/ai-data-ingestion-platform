import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { MetricsService } from './metrics.service.js';

function fakePrisma(fail: boolean) {
  const result = <T>(value: T) => (fail ? vi.fn().mockRejectedValue(new Error('db down')) : vi.fn().mockResolvedValue(value));
  return {
    ingestionJob: {
      groupBy: result([{ status: 'QUEUED', _count: { _all: 4 } }]),
      findFirst: result(null),
      count: result(2),
    },
    dataSource: { count: result(1) },
  } as unknown as PrismaService;
}

describe('MetricsService', () => {
  it('turns database rows into gauges, with zeroes for statuses that have no jobs', async () => {
    const text = await new MetricsService(fakePrisma(false)).render();
    expect(text).toContain('ingest_jobs_active{status="QUEUED"} 4');
    expect(text).toContain('ingest_jobs_active{status="RUNNING"} 0');
    expect(text).toContain('ingest_oldest_queued_job_age_seconds 0');
    expect(text).toContain('ingest_jobs_stale_leases 2');
    expect(text).toContain('ingest_sources_paused 1');
    expect(text).toContain('ingest_metrics_collect_errors_total 0');
  });

  it('still renders, counts the failures and leaks nothing when the database is down', async () => {
    const service = new MetricsService(fakePrisma(true));
    const text = await service.render();
    expect(text).toMatch(/ingest_metrics_collect_errors_total [1-9]/);
    expect(text).toContain('process_cpu_user_seconds_total');
    expect(text).not.toContain('db down');
  });

  it('groups request timings by method, route and status class', async () => {
    const service = new MetricsService(fakePrisma(false));
    service.observeRequest('POST', '/v1/search', 200, 0.04);
    service.observeRequest('POST', '/v1/search', 429, 0.001);
    const text = await service.render();
    expect(text).toContain('ingest_http_request_duration_seconds_count{method="POST",route="/v1/search",status_class="2xx"} 1');
    expect(text).toContain('ingest_http_request_duration_seconds_count{method="POST",route="/v1/search",status_class="4xx"} 1');
    expect(text).toContain('ingest_http_request_duration_seconds_bucket{le="0.05",method="POST",route="/v1/search",status_class="2xx"} 1');
  });

  it('keeps each instance in its own registry', async () => {
    const a = new MetricsService(fakePrisma(false));
    const b = new MetricsService(fakePrisma(false));
    a.observeRequest('GET', '/x', 200, 0.1);
    expect(await b.render()).not.toContain('route="/x"');
  });
});
