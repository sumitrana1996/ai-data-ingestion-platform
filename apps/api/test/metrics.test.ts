import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { session, startApp, unique } from './helpers.js';

const TOKEN = 'metrics-token-0123456789';
let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let prisma: PrismaService;
let off: Awaited<ReturnType<typeof startApp>>;

beforeAll(async () => {
  ({ app, http } = await startApp({ METRICS_TOKEN: TOKEN }));
  prisma = app.get(PrismaService);
  off = await startApp();
});
afterAll(async () => {
  await app?.close();
  await off?.app.close();
});

const scrape = () => http.get('/metrics').set('Authorization', `Bearer ${TOKEN}`);

function value(body: string, series: string): number | undefined {
  const line = body.split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.split(' ')[1]) : undefined;
}

describe('metrics endpoint', () => {
  it('does not exist unless a token is configured', async () => {
    await off.http.get('/metrics').expect(404);
    await off.http.get('/metrics').set('Authorization', `Bearer ${TOKEN}`).expect(404);
  });

  it('requires the bearer token', async () => {
    await http.get('/metrics').expect(401);
    await http.get('/metrics').set('Authorization', 'Bearer wrong-token-0123456789').expect(401);
    await http.get('/metrics').set('Authorization', TOKEN).expect(401);
  });

  it('serves Prometheus text with the job and process metrics', async () => {
    const res = await scrape().expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.headers['cache-control']).toBe('no-store');
    for (const name of [
      'ingest_jobs_active{status="QUEUED"}',
      'ingest_oldest_queued_job_age_seconds',
      'ingest_jobs_stale_leases',
      'ingest_jobs_finished_last_hour{status="FAILED"}',
      'ingest_sources_paused',
      'process_cpu_user_seconds_total',
    ]) {
      expect(value(res.text, name), name).toBeTypeOf('number');
    }
    expect(res.text).not.toContain('metrics-token');
  });

  it('times requests by route pattern, not by real path, and keeps health and metrics out', async () => {
    const auth = session(unique('user'), unique('org'), 'admin');
    const project = (await http.post('/v1/projects').set('Authorization', auth).send({ name: 'P' }).expect(201)).body;
    await http.get(`/v1/projects/${project.id}`).set('Authorization', auth).expect(200);
    await http.get('/v1/projects/00000000-0000-4000-8000-000000000000').set('Authorization', auth).expect(404);
    await http.get('/health').expect(200);
    await http.get('/definitely/not/a/route').expect(404);
    const body = (await scrape().expect(200)).text;
    const count = (labels: string) => value(body, `ingest_http_request_duration_seconds_count{${labels}}`);
    expect(count('method="POST",route="/v1/projects",status_class="2xx"')).toBeGreaterThanOrEqual(1);
    expect(count('method="GET",route="/v1/projects/:projectId",status_class="2xx"')).toBeGreaterThanOrEqual(1);
    expect(count('method="GET",route="/v1/projects/:projectId",status_class="4xx"')).toBeGreaterThanOrEqual(1);
    expect(body).not.toContain(project.id);
    expect(body).not.toContain('route="/health"');
    expect(body).not.toContain('route="/metrics"');
    expect(body).not.toContain('/definitely');
  });

  it('reports queue depth, waiting time, stale leases, failures and paused sources from the database', async () => {
    const auth = session(unique('user'), unique('org'), 'admin');
    const project = (await http.post('/v1/projects').set('Authorization', auth).send({ name: 'P' }).expect(201)).body;
    const source = (
      await http.post('/v1/sources').set('Authorization', auth).send({ type: 'upload', project_id: project.id, name: 'F' }).expect(201)
    ).body;
    const before = (await scrape()).text;
    await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(202);
    const job = await prisma.ingestionJob.findFirstOrThrow({ where: { projectId: project.id } });
    await prisma.ingestionJob.update({ where: { id: job.id }, data: { runAfter: new Date(Date.now() - 90_000) } });

    const queued = (await scrape()).text;
    expect(value(queued, 'ingest_jobs_active{status="QUEUED"}')).toBe((value(before, 'ingest_jobs_active{status="QUEUED"}') ?? 0) + 1);
    expect(value(queued, 'ingest_oldest_queued_job_age_seconds')).toBeGreaterThanOrEqual(89);

    await prisma.ingestionJob.update({
      where: { id: job.id },
      data: { status: 'RUNNING', leaseUntil: new Date(Date.now() - 1000) },
    });
    const stale = (await scrape()).text;
    expect(value(stale, 'ingest_jobs_stale_leases')).toBeGreaterThanOrEqual(1);
    expect(value(stale, 'ingest_jobs_active{status="RUNNING"}')).toBeGreaterThanOrEqual(1);

    await prisma.ingestionJob.update({ where: { id: job.id }, data: { status: 'FAILED', finishedAt: new Date(), leaseUntil: null } });
    await prisma.dataSource.update({ where: { id: source.id }, data: { status: 'PAUSED' } });
    const done = (await scrape()).text;
    expect(value(done, 'ingest_jobs_finished_last_hour{status="FAILED"}')).toBeGreaterThanOrEqual(1);
    expect(value(done, 'ingest_sources_paused')).toBeGreaterThanOrEqual(1);
    expect(value(done, 'ingest_jobs_stale_leases')).toBe((value(before, 'ingest_jobs_stale_leases') ?? 0));
  });
});
