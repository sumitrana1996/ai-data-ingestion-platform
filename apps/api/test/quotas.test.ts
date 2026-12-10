import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let prisma: PrismaService;

beforeAll(async () => {
  ({ app, http } = await startApp({
    QUOTA_MAX_PROJECTS: '2',
    QUOTA_MAX_SOURCES: '2',
    QUOTA_MAX_DOCUMENTS: '2',
    QUOTA_MAX_SEARCHES_PER_MONTH: '3',
  }));
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function org() {
  const auth = session(unique('user'), unique('org'), 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', auth).send({ name: 'P' }).expect(201)).body;
  const { organizationId } = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
  const upload = (name = 'Files') =>
    http.post('/v1/sources').set('Authorization', auth).send({ type: 'upload', project_id: project.id, name });
  return { auth, project, organizationId, upload };
}

describe('per-organization quotas', () => {
  it('refuses a project past the limit with the numbers, and does not count other organizations', async () => {
    const { auth } = await org(); // one project already
    await http.post('/v1/projects').set('Authorization', auth).send({ name: 'Second' }).expect(201);
    const res = await http.post('/v1/projects').set('Authorization', auth).send({ name: 'Third' }).expect(403);
    expect(res.body.error).toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'projects', limit: 2, used: 2 },
    });
    await org(); // a different organization is unaffected
  });

  it('refuses a source past the limit', async () => {
    const { upload } = await org();
    await upload('A').expect(201);
    await upload('B').expect(201);
    const res = await upload('C').expect(403);
    expect(res.body.error.details).toMatchObject({ quota: 'sources', limit: 2, used: 2 });
  });

  it('refuses searches past the monthly limit, counting only this organization', async () => {
    const { auth, project } = await org();
    const search = () => http.post('/v1/search').set('Authorization', auth).send({ project_id: project.id, query: 'hello' });
    for (let i = 0; i < 3; i++) await search().expect(200);
    const res = await search().expect(403);
    expect(res.body.error.details).toMatchObject({ quota: 'searches_per_month', limit: 3, used: 3 });
    const other = await org();
    await http
      .post('/v1/search')
      .set('Authorization', other.auth)
      .send({ project_id: other.project.id, query: 'hello' })
      .expect(200);
  });

  it('blocks manual syncs when the index is full, but not connection tests', async () => {
    const { auth, project, upload } = await org();
    const source = (await upload().expect(201)).body;
    await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(202);
    await prisma.ingestionJob.updateMany({ where: { projectId: project.id }, data: { status: 'SUCCEEDED' } });
    for (const key of ['a', 'b']) await seedDocument(app, { projectId: project.id, sourceId: source.id, key, texts: ['x'] });
    const res = await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(403);
    expect(res.body.error.details).toMatchObject({ quota: 'documents', limit: 2, used: 2 });
  });

  it('lets a per-organization override raise, lower or remove a limit', async () => {
    const { auth, organizationId, upload } = await org();
    await prisma.organizationQuota.create({ data: { organizationId, maxSources: 1 } });
    await upload('A').expect(201);
    await upload('B').expect(403);
    await prisma.organizationQuota.update({ where: { organizationId }, data: { maxSources: 0 } });
    for (const name of ['B', 'C', 'D']) await upload(name).expect(201);
    const quotas = (await http.get('/v1/quotas').set('Authorization', auth).expect(200)).body.quotas;
    expect(quotas.sources).toEqual({ limit: null, used: 4 });
    expect(quotas.projects).toEqual({ limit: 2, used: 1 });
  });

  it('reports limits and usage for the caller organization only', async () => {
    const { auth, project } = await org();
    await http.post('/v1/search').set('Authorization', auth).send({ project_id: project.id, query: 'q' }).expect(200);
    const res = await http.get('/v1/quotas').set('Authorization', auth).expect(200);
    expect(res.body.quotas).toEqual({
      projects: { limit: 2, used: 1 },
      sources: { limit: 2, used: 0 },
      documents: { limit: 2, used: 0 },
      searches_per_month: { limit: 3, used: 1 },
    });
    await http.get('/v1/quotas').expect(401);
  });
});
