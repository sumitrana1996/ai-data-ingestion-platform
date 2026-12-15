import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let prisma: PrismaService;

beforeAll(async () => {
  ({ app, http } = await startApp());
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function tenant() {
  const clerkOrg = unique('org');
  const admin = session(unique('admin'), clerkOrg, 'admin');
  const member = session(unique('member'), clerkOrg, 'member');
  await http.get('/v1/me').set('Authorization', member).expect(200); // mirrors the member locally
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
  const source = (
    await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'github', project_id: project.id, name: 'Code', config: { repos: ['acme/secret-repo'] }, credential: { token: 'ghp_original_token_123' }, schedule_minutes: 60 })
      .expect(201)
  ).body;
  return { admin, member, project, source, base: `/v1/projects/${project.id}/memory` };
}

describe('the member view', () => {
  it('lets members search, see sources with their health, and read jobs and memory', async () => {
    const t = await tenant();
    await http.post('/v1/search').set('Authorization', t.member).send({ query: 'x', project_id: t.project.id }).expect(200);
    const list = (await http.get(`/v1/sources?project_id=${t.project.id}`).set('Authorization', t.member).expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: t.source.id, name: 'Code', type: 'github', status: 'ACTIVE' });
    expect(list[0].pipeline.schedule_minutes).toBe(60);
    await http.get('/v1/jobs').set('Authorization', t.member).expect(200);
    await http.get(`${t.base}/health`).set('Authorization', t.member).expect(200);
  });

  it('hides how a source connects from members, but not from admins', async () => {
    const t = await tenant();
    const one = (await http.get(`/v1/sources/${t.source.id}`).set('Authorization', t.member).expect(200)).body;
    expect(one.config).toEqual({});
    expect(one.connection).toBeNull();
    expect(JSON.stringify(one)).not.toContain('secret-repo');
    const adminView = (await http.get(`/v1/sources/${t.source.id}`).set('Authorization', t.admin).expect(200)).body;
    expect(adminView.config).toEqual({ repos: ['acme/secret-repo'] });
  });

  it('refuses members every admin action, on the API and not only in the UI', async () => {
    const t = await tenant();
    const m = (r: ReturnType<typeof http.get>) => r.set('Authorization', t.member);
    await m(http.post('/v1/sources')).send({ type: 'upload', project_id: t.project.id, name: 'U' }).expect(403);
    await m(http.post(`/v1/sources/${t.source.id}/sync`)).expect(403);
    await m(http.post(`/v1/sources/${t.source.id}/test`)).expect(403);
    await m(http.patch(`/v1/sources/${t.source.id}`)).send({ name: 'No' }).expect(403);
    await m(http.post(`/v1/sources/${t.source.id}/disconnect`)).send({}).expect(403);
    await m(http.delete(`/v1/sources/${t.source.id}`)).expect(403);
    await m(http.post('/v1/oauth/notion/start')).expect(403);
    await m(http.get(`/v1/projects/${t.project.id}/api-keys`)).expect(403);
    await m(http.post(`/v1/projects/${t.project.id}/api-keys`)).send({ name: 'k' }).expect(403);
    await m(http.post(`${t.base}/agents`)).send({ name: 'a' }).expect(403);
    await m(http.get(`${t.base}/agents`)).expect(403);
    await m(http.get(`${t.base}/access-log`)).expect(403);
    await m(http.patch(`/v1/projects/${t.project.id}`)).send({ name: 'Renamed' }).expect(403);
    await m(http.delete(`/v1/projects/${t.project.id}`)).expect(403);
    await m(http.get('/v1/members')).expect(403);
    await m(http.get('/v1/audit-logs')).expect(403);
    const still = await prisma.dataSource.findUnique({ where: { id: t.source.id } });
    expect(still?.name).toBe('Code');
  });

  it('keeps admins able to do all of it', async () => {
    const t = await tenant();
    await http.get(`${t.base}/agents`).set('Authorization', t.admin).expect(200);
    await http.get(`${t.base}/access-log`).set('Authorization', t.admin).expect(200);
    await http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.admin).expect(202);
  });
});
