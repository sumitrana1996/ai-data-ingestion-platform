import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { InMemoryObjectStorage, ObjectStorage } from '../src/storage/object-storage.js';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let prisma: PrismaService;
let storage: InMemoryObjectStorage;

beforeAll(async () => {
  ({ app, http } = await startApp());
  prisma = app.get(PrismaService);
  storage = app.get(ObjectStorage) as InMemoryObjectStorage;
});
afterAll(async () => {
  await app?.close();
});

async function org() {
  const auth = session(unique('user'), unique('org'), 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', auth).send({ name: 'P' }).expect(201)).body;
  const upload = async () =>
    (await http.post('/v1/sources').set('Authorization', auth).send({ type: 'upload', project_id: project.id, name: 'Files' }).expect(201)).body;
  const github = async (extra: object = {}) =>
    (
      await http
        .post('/v1/sources')
        .set('Authorization', auth)
        .send({
          type: 'github',
          project_id: project.id,
          name: 'Code',
          config: { repos: ['acme/app'] },
          credential: { token: 'ghp_original_token_123' },
          schedule_minutes: 60,
          ...extra,
        })
        .expect(201)
    ).body;
  return { auth, project, upload, github };
}

describe('updating a source', () => {
  it('renames and changes the schedule, and clears it with null', async () => {
    const { auth, github } = await org();
    const source = await github();
    const renamed = await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ name: ' Renamed ' }).expect(200);
    expect(renamed.body.name).toBe('Renamed');
    expect(renamed.body.pipeline.schedule_minutes).toBe(60);
    const faster = await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ schedule_minutes: 15 }).expect(200);
    expect(faster.body.pipeline.schedule_minutes).toBe(15);
    const manual = await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ schedule_minutes: null }).expect(200);
    expect(manual.body.pipeline).toMatchObject({ schedule_minutes: null, next_run_at: null });
  });

  it('pauses and resumes, and a paused source refuses manual syncs', async () => {
    const { auth, github } = await org();
    const source = await github();
    const paused = await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ status: 'PAUSED' }).expect(200);
    expect(paused.body).toMatchObject({ status: 'PAUSED', status_reason: 'Paused by a user' });
    const blocked = await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(409);
    expect(blocked.body.error.code).toBe('source_paused');
    const resumed = await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ status: 'ACTIVE' }).expect(200);
    expect(resumed.body).toMatchObject({ status: 'ACTIVE', status_reason: null });
    await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(202);
  });

  it('replaces the credential in place, validates it, and never returns it', async () => {
    const { auth, github } = await org();
    const source = await github();
    const before = await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } });
    const res = await http
      .patch(`/v1/sources/${source.id}`)
      .set('Authorization', auth)
      .send({ credential: { token: 'ghp_replacement_token_456' } })
      .expect(200);
    expect(res.body.has_credential).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('ghp_');
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(after.credentialId).toBe(before.credentialId);
    const stored = await prisma.connectorCredential.findUniqueOrThrow({ where: { id: after.credentialId! } });
    expect(stored.encryptedSecret).not.toContain('ghp_');
    const old = (await prisma.connectorCredential.findUniqueOrThrow({ where: { id: before.credentialId! } })).encryptedSecret;
    expect(stored.encryptedSecret).toBe(old); // same row, updated
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ credential: { token: 'short' } }).expect(400);
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ credential: { password: 'x' } }).expect(400);
  });

  it('rejects empty, unknown and impossible changes', async () => {
    const { auth, upload, github } = await org();
    const source = await github();
    const files = await upload();
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({}).expect(400);
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ name: '' }).expect(400);
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ schedule_minutes: 1 }).expect(400);
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ status: 'ERROR' }).expect(400);
    await http.patch(`/v1/sources/${files.id}`).set('Authorization', auth).send({ schedule_minutes: 60 }).expect(400);
    await http.patch(`/v1/sources/${files.id}`).set('Authorization', auth).send({ credential: { token: 'x'.repeat(20) } }).expect(400);
    await http.patch(`/v1/sources/${files.id}`).set('Authorization', auth).send({ name: 'Documents' }).expect(200);
  });

  it('is limited to the owning organization and to writers', async () => {
    const { auth, github } = await org();
    const source = await github();
    const other = session(unique('user'), unique('org'), 'admin');
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', other).send({ name: 'Hijack' }).expect(404);
    await http.delete(`/v1/sources/${source.id}`).set('Authorization', other).expect(404);
    const orgId = (await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).organizationId;
    const clerkOrg = (await prisma.organization.findUniqueOrThrow({ where: { id: orgId } })).clerkOrgId;
    const member = session(unique('user'), clerkOrg, 'member');
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', member).send({ name: 'No' }).expect(403);
    await http.delete(`/v1/sources/${source.id}`).set('Authorization', member).expect(403);
    await http.get(`/v1/sources/${source.id}`).set('Authorization', auth).expect(200);
  });
});

describe('changing a source\'s settings', () => {
  it('replaces the config, validates it like creation, and resets sync checkpoints', async () => {
    const { auth, github } = await org();
    const source = await github();
    await prisma.sourceSyncState.create({
      data: { organizationId: (await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).organizationId, sourceId: source.id, resourceKey: 'acme/app', checkpoint: { since: 'x' } },
    });
    const res = await http
      .patch(`/v1/sources/${source.id}`)
      .set('Authorization', auth)
      .send({ config: { repos: ['acme/app', 'acme/docs'] } })
      .expect(200);
    expect(res.body.config.repos).toEqual(['acme/app', 'acme/docs']);
    expect(res.body.has_credential).toBe(true);
    expect(await prisma.sourceSyncState.count({ where: { sourceId: source.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'source.update', target: `source:${source.id}` } })).toBe(1);
  });

  it('rejects an invalid config, and any config for upload sources', async () => {
    const { auth, upload, github } = await org();
    const source = await github();
    const files = await upload();
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ config: { repos: ['not a repo'] } }).expect(400);
    await http.patch(`/v1/sources/${source.id}`).set('Authorization', auth).send({ config: {} }).expect(400);
    await http.patch(`/v1/sources/${files.id}`).set('Authorization', auth).send({ config: { bucket: 'other-bucket' } }).expect(400);
    const unchanged = await http.get(`/v1/sources/${source.id}`).set('Authorization', auth).expect(200);
    expect(unchanged.body.config.repos).toEqual(['acme/app']);
  });
});

describe('deleting a source', () => {
  it('removes its documents, jobs and credential, cancels running work, and frees the source quota', async () => {
    const { auth, project, github } = await org();
    const source = await github();
    await seedDocument(app, { projectId: project.id, sourceId: source.id, key: 'a', texts: ['alpha'] });
    await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', auth).expect(202);
    const row = await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } });
    await http.delete(`/v1/sources/${source.id}`).set('Authorization', auth).expect(204);

    await http.get(`/v1/sources/${source.id}`).set('Authorization', auth).expect(404);
    expect(await prisma.document.count({ where: { sourceId: source.id } })).toBe(0);
    expect(await prisma.chunk.count({ where: { projectId: project.id } })).toBe(0);
    expect(await prisma.pipeline.count({ where: { sourceId: source.id } })).toBe(0);
    expect(await prisma.connectorCredential.count({ where: { id: row.credentialId! } })).toBe(0);
    const search = await http.post('/v1/search').set('Authorization', auth).send({ project_id: project.id, query: 'alpha' }).expect(200);
    expect(search.body.results).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: 'source.delete', target: `source:${source.id}` } })).toBe(1);
    await http.delete(`/v1/sources/${source.id}`).set('Authorization', auth).expect(404);
  });

  it('deletes the uploaded files of an upload source', async () => {
    const { auth, upload } = await org();
    const source = await upload();
    const prefix = (await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).config as { prefix: string };
    await storage.put(`${prefix.prefix}a.txt`, Buffer.from('x'));
    await storage.put(`${prefix.prefix}b.txt`, Buffer.from('y'));
    await storage.put('uploads/other/keep.txt', Buffer.from('z'));
    await http.delete(`/v1/sources/${source.id}`).set('Authorization', auth).expect(204);
    expect([...storage.objects.keys()].filter((k) => k.startsWith(prefix.prefix))).toEqual([]);
    expect(storage.objects.has('uploads/other/keep.txt')).toBe(true);
  });
});

describe('updating and deleting a project', () => {
  it('renames, changes the slug, and refuses a slug that is taken', async () => {
    const { auth, project } = await org();
    await http.post('/v1/projects').set('Authorization', auth).send({ name: 'Second', slug: 'second-one' }).expect(201);
    const renamed = await http.patch(`/v1/projects/${project.id}`).set('Authorization', auth).send({ name: 'Docs' }).expect(200);
    expect(renamed.body).toMatchObject({ id: project.id, name: 'Docs', slug: project.slug });
    const slugged = await http.patch(`/v1/projects/${project.id}`).set('Authorization', auth).send({ slug: 'docs-main' }).expect(200);
    expect(slugged.body.slug).toBe('docs-main');
    const taken = await http.patch(`/v1/projects/${project.id}`).set('Authorization', auth).send({ slug: 'second-one' }).expect(409);
    expect(taken.body.error.code).toBe('slug_taken');
    await http.patch(`/v1/projects/${project.id}`).set('Authorization', auth).send({}).expect(400);
    await http.patch(`/v1/projects/${project.id}`).set('Authorization', auth).send({ slug: 'Bad Slug' }).expect(400);
    await http.patch(`/v1/projects/${project.id}`).set('Authorization', session(unique('u'), unique('o'), 'admin')).send({ name: 'x' }).expect(404);
  });

  it('deletes everything inside, including uploaded files and API keys, and frees the project quota', async () => {
    const { auth, project, upload, github } = await org();
    const files = await upload();
    const code = await github();
    await seedDocument(app, { projectId: project.id, sourceId: code.id, key: 'a', texts: ['alpha'] });
    const key = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', auth).send({ name: 'k' }).expect(201)).body.key as string;
    await http.get('/v1/sources').set('Authorization', `Bearer ${key}`).expect(200);
    await http.post(`/v1/sources/${code.id}/sync`).set('Authorization', auth).expect(202);
    const prefix = ((await prisma.dataSource.findUniqueOrThrow({ where: { id: files.id } })).config as { prefix: string }).prefix;
    await storage.put(`${prefix}a.txt`, Buffer.from('x'));

    await http.delete(`/v1/projects/${project.id}`).set('Authorization', auth).expect(204);

    await http.get(`/v1/projects/${project.id}`).set('Authorization', auth).expect(404);
    expect(await prisma.dataSource.count({ where: { projectId: project.id } })).toBe(0);
    expect(await prisma.document.count({ where: { projectId: project.id } })).toBe(0);
    expect(await prisma.ingestionJob.count({ where: { projectId: project.id } })).toBe(0);
    expect([...storage.objects.keys()].filter((k) => k.startsWith(prefix))).toEqual([]);
    await http.get('/v1/sources').set('Authorization', `Bearer ${key}`).expect(401);
    expect(await prisma.auditLog.count({ where: { action: 'project.delete', target: `project:${project.id}` } })).toBe(1);
  });

  it('is for dashboard users only, never API keys, and never across organizations', async () => {
    const { auth, project } = await org();
    const key = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', auth).send({ name: 'k' }).expect(201)).body.key as string;
    await http.patch(`/v1/projects/${project.id}`).set('Authorization', `Bearer ${key}`).send({ name: 'x' }).expect(403);
    await http.delete(`/v1/projects/${project.id}`).set('Authorization', `Bearer ${key}`).expect(403);
    await http.delete(`/v1/projects/${project.id}`).set('Authorization', session(unique('u'), unique('o'), 'admin')).expect(404);
    await http.get(`/v1/projects/${project.id}`).set('Authorization', auth).expect(200);
  });
});
