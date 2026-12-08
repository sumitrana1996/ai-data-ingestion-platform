import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ObjectStorage, InMemoryObjectStorage } from '../src/storage/object-storage.js';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let storage: InMemoryObjectStorage;

beforeAll(async () => {
  ({ app, http } = await startApp());
  storage = app.get(ObjectStorage) as InMemoryObjectStorage;
});
afterAll(async () => {
  await app?.close();
});

async function tenant() {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
  const source = (
    await http.post('/v1/sources').set('Authorization', admin).send({ type: 'upload', project_id: project.id, name: 'Uploads' }).expect(201)
  ).body;
  return { org, admin, project, source };
}

describe('uploads', () => {
  it('stores files under the source prefix and queues a sync', async () => {
    const t = await tenant();
    const res = await http
      .post(`/v1/sources/${t.source.id}/files`)
      .set('Authorization', t.admin)
      .attach('files', Buffer.from('hello world'), 'notes.txt')
      .attach('files', Buffer.from('# Title'), 'readme.md')
      .expect(202);
    expect(res.body.uploaded.map((f: { filename: string }) => f.filename).sort()).toEqual(['notes.txt', 'readme.md']);
    expect(res.body.job).toMatchObject({ status: 'QUEUED' });
    expect(t.source.config.prefix).toContain(t.source.id);
    expect(storage.objects.has(`${t.source.config.prefix}notes.txt`)).toBe(true);
  });

  it('rejects unsupported types, empty files and missing files', async () => {
    const t = await tenant();
    const post = () => http.post(`/v1/sources/${t.source.id}/files`).set('Authorization', t.admin);
    expect((await post().attach('files', Buffer.from('x'), 'a.exe').expect(415)).body.error.code).toBeDefined();
    await post().attach('files', Buffer.alloc(0), 'a.txt').expect(400);
    await post().expect(400);
  });

  it('rejects files over the size limit', async () => {
    const t = await tenant();
    await http
      .post(`/v1/sources/${t.source.id}/files`)
      .set('Authorization', t.admin)
      .attach('files', Buffer.alloc(2 * 1024 * 1024, 'a'), 'big.txt')
      .expect(413);
  });

  it('hides the source from other organizations', async () => {
    const t = await tenant();
    const other = session(unique('user'), unique('org'), 'admin');
    await http.post(`/v1/sources/${t.source.id}/files`).set('Authorization', other).attach('files', Buffer.from('x'), 'a.txt').expect(404);
  });

  it('refuses uploads to S3 sources', async () => {
    const t = await tenant();
    const s3 = (
      await http
        .post('/v1/sources')
        .set('Authorization', t.admin)
        .send({ type: 's3', project_id: t.project.id, name: 'B', config: { bucket: 'bucket-one', region: 'us-east-1' } })
        .expect(201)
    ).body;
    const res = await http.post(`/v1/sources/${s3.id}/files`).set('Authorization', t.admin).attach('files', Buffer.from('x'), 'a.txt');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('documents', () => {
  it('lists documents scoped to the tenant', async () => {
    const t = await tenant();
    const other = await tenant();
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'a.txt', texts: ['x'] });
    await seedDocument(app, { projectId: other.project.id, sourceId: other.source.id, key: 'b.txt', texts: ['x'] });
    const res = await http.get('/v1/documents').set('Authorization', t.admin).query({ project_id: t.project.id }).expect(200);
    expect(res.body.data.map((d: { external_id: string }) => d.external_id)).toEqual(['a.txt']);
  });

  it('deletes an uploaded document and removes it from search', async () => {
    const t = await tenant();
    const { documentId } = await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: `${t.source.config.prefix}gone.txt`, texts: ['deleteme token'] });
    storage.objects.set(`${t.source.config.prefix}gone.txt`, { body: Buffer.from('x') });
    await http.delete(`/v1/documents/${documentId}`).set('Authorization', t.admin).expect(200);
    expect(storage.objects.has(`${t.source.config.prefix}gone.txt`)).toBe(false);
    const res = await http.post('/v1/search').set('Authorization', t.admin).send({ query: 'deleteme', project_id: t.project.id }).expect(200);
    expect(res.body.results).toEqual([]);
  });

  it('will not delete documents from S3 sources', async () => {
    const t = await tenant();
    const s3 = (
      await http
        .post('/v1/sources')
        .set('Authorization', t.admin)
        .send({ type: 's3', project_id: t.project.id, name: 'B', config: { bucket: 'bucket-one', region: 'us-east-1' } })
        .expect(201)
    ).body;
    const { documentId } = await seedDocument(app, { projectId: t.project.id, sourceId: s3.id, key: 'k.txt', texts: ['x'] });
    const res = await http.delete(`/v1/documents/${documentId}`).set('Authorization', t.admin).expect(409);
    expect(res.body.error.code).toBe('source_managed');
  });

  it('returns 404 when deleting another organization’s document', async () => {
    const t = await tenant();
    const other = await tenant();
    const { documentId } = await seedDocument(app, { projectId: other.project.id, sourceId: other.source.id, key: 'a.txt', texts: ['x'] });
    await http.delete(`/v1/documents/${documentId}`).set('Authorization', t.admin).expect(404);
  });
});
