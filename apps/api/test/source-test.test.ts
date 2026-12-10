import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp());
});
afterAll(async () => {
  await app?.close();
});

async function setup() {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
  const s3 = (
    await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 's3', project_id: project.id, name: 'B', config: { bucket: 'bucket-one', region: 'us-east-1' } })
      .expect(201)
  ).body;
  const upload = (await http.post('/v1/sources').set('Authorization', admin).send({ type: 'upload', project_id: project.id, name: 'U' }).expect(201)).body;
  return { admin, org, project, s3, upload };
}

describe('POST /v1/sources/:id/test', () => {
  it('queues a test job without starting a sync', async () => {
    const { admin, s3 } = await setup();
    const res = await http.post(`/v1/sources/${s3.id}/test`).set('Authorization', admin).expect(202);
    expect(res.body).toMatchObject({ trigger: 'TEST', status: 'QUEUED' });
  });

  it('does not run while another job is active, using the standard conflict', async () => {
    const { admin, s3 } = await setup();
    await http.post(`/v1/sources/${s3.id}/sync`).set('Authorization', admin).expect(202);
    const res = await http.post(`/v1/sources/${s3.id}/test`).set('Authorization', admin).expect(409);
    expect(res.body.error.code).toBe('job_already_active');
  });

  it('has nothing to test for upload sources', async () => {
    const { admin, upload } = await setup();
    await http.post(`/v1/sources/${upload.id}/test`).set('Authorization', admin).expect(400);
  });

  it('is scoped to the organization and needs write access', async () => {
    const { org, s3 } = await setup();
    await http.post(`/v1/sources/${s3.id}/test`).set('Authorization', session(unique('user'), unique('org'), 'admin')).expect(404);
    await http.post(`/v1/sources/${s3.id}/test`).set('Authorization', session(unique('user'), org, 'member')).expect(403);
  });

  it('cannot be retried into a real sync', async () => {
    const { admin, s3 } = await setup();
    const job = (await http.post(`/v1/sources/${s3.id}/test`).set('Authorization', admin).expect(202)).body;
    const prisma = app.get(PrismaService);
    await prisma.ingestionJob.update({ where: { id: job.id }, data: { status: 'FAILED', finishedAt: new Date() } });
    const res = await http.post(`/v1/jobs/${job.id}/retry`).set('Authorization', admin).expect(409);
    expect(res.body.error.code).toBe('job_not_retryable');
  });
});
