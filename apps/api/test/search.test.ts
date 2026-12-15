import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EmbeddingProvider, FakeEmbeddingProvider } from '../src/embeddings/embedding-provider.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp());
});
afterAll(async () => {
  await app?.close();
});

async function tenant() {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Docs' }).expect(201)).body;
  const source = (
    await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 's3', project_id: project.id, name: 'Bucket', config: { bucket: 'bucket-one', region: 'us-east-1' } })
      .expect(201)
  ).body;
  const key = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', admin).send({ name: 'k' }).expect(201)).body;
  return { org, admin, project, source, apiKey: `Bearer ${key.key}` };
}

const search = (auth: string, body: object) => http.post('/v1/search').set('Authorization', auth).send(body);

describe('search results', () => {
  it('ranks the most relevant chunk first and cites its source', async () => {
    const t = await tenant();
    await seedDocument(app, {
      projectId: t.project.id,
      sourceId: t.source.id,
      key: 'hr/refunds.pdf',
      title: 'Refund policy',
      texts: ['Customers may request a refund within 30 days of purchase.', 'The office parking lot closes at 9 pm.'],
    });
    const res = await search(t.apiKey, { query: 'refund within 30 days' }).expect(200);
    expect(res.body.request_id).toMatch(/^req_/);
    expect(res.body.results[0]).toMatchObject({
      content: expect.stringContaining('refund within 30 days'),
      heading_path: ['Handbook'],
      source: { title: 'Refund policy', page: 1, source_id: t.source.id, source_type: 's3', external_id: 'hr/refunds.pdf' },
    });
    expect(res.body.results[0].score).toBeGreaterThan(res.body.results[1].score);
  });

  it('finds keyword matches even when a chunk has no embedding (full-text half of hybrid search)', async () => {
    const t = await tenant();
    await seedDocument(app, {
      projectId: t.project.id,
      sourceId: t.source.id,
      key: 'a.txt',
      texts: ['The zxqv protocol handles retries.'],
      withEmbeddings: false,
    });
    const res = await search(t.apiKey, { query: 'zxqv' }).expect(200);
    expect(res.body.results).toHaveLength(1);
  });

  it('honours top_k', async () => {
    const t = await tenant();
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'a.txt', texts: Array.from({ length: 8 }, (_, i) => `leave policy part ${i}`) });
    expect((await search(t.apiKey, { query: 'leave policy', top_k: 3 }).expect(200)).body.results).toHaveLength(3);
    expect((await search(t.apiKey, { query: 'leave policy' }).expect(200)).body.results).toHaveLength(5);
  });

  it('returns an empty list when nothing matches', async () => {
    const t = await tenant();
    expect((await search(t.apiKey, { query: 'anything' }).expect(200)).body.results).toEqual([]);
  });

  it('only searches active documents and their active version', async () => {
    const t = await tenant();
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'gone.txt', texts: ['uniquetermalpha deleted'], status: 'DELETED' });
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'old.txt', texts: ['uniquetermalpha inactive version'], activate: false });
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'live.txt', texts: ['uniquetermalpha live'] });
    const res = await search(t.apiKey, { query: 'uniquetermalpha' }).expect(200);
    expect(res.body.results.map((r: { source: { external_id: string } }) => r.source.external_id)).toEqual(['live.txt']);
  });

  it('filters by source and source type', async () => {
    const t = await tenant();
    const other = (
      await http
        .post('/v1/sources')
        .set('Authorization', t.admin)
        .send({ type: 'upload', project_id: t.project.id, name: 'Uploads' })
        .expect(201)
    ).body;
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 's3.txt', texts: ['shared topic text'] });
    await seedDocument(app, { projectId: t.project.id, sourceId: other.id, key: 'up.txt', texts: ['shared topic text'] });
    const ids = async (filters: object) =>
      (await search(t.apiKey, { query: 'shared topic', filters }).expect(200)).body.results.map(
        (r: { source: { external_id: string } }) => r.source.external_id,
      );
    expect(await ids({ source_ids: [other.id] })).toEqual(['up.txt']);
    expect(await ids({ source_types: ['s3'] })).toEqual(['s3.txt']);
    expect((await ids({})).sort()).toEqual(['s3.txt', 'up.txt']);
  });

  it('uses the indexed query path for the default OpenAI model and still returns correct results', async () => {
    const t = await tenant();
    const provider = new FakeEmbeddingProvider(1536) as FakeEmbeddingProvider & { modelId: string };
    Object.defineProperty(provider, 'modelId', { value: 'openai/text-embedding-3-small' });
    const search_ = app.get((await import('../src/search/search.service.js')).SearchService) as unknown as { embeddings: EmbeddingProvider };
    const seeded = search_.embeddings;
    search_.embeddings = provider;
    try {
      const prisma = app.get(PrismaService);
      const project = await prisma.project.findUniqueOrThrow({ where: { id: t.project.id } });
      const doc = await prisma.document.create({ data: { organizationId: project.organizationId, projectId: project.id, sourceId: t.source.id, externalId: 'idx.txt' } });
      const version = await prisma.documentVersion.create({ data: { organizationId: project.organizationId, documentId: doc.id, versionNo: 1, contentHash: 'h' } });
      await prisma.document.update({ where: { id: doc.id }, data: { activeVersionId: version.id } });
      const texts = ['Indexed path refund policy', 'Unrelated parking notice'];
      const vectors = await provider.embed(texts);
      for (const [i, text] of texts.entries()) {
        const chunk = await prisma.chunk.create({ data: { organizationId: project.organizationId, projectId: project.id, documentVersionId: version.id, ordinal: i, content: text } });
        await prisma.$executeRaw`INSERT INTO embeddings (id, organization_id, project_id, chunk_id, model_id, dimensions, embedding)
          VALUES (gen_random_uuid(), ${project.organizationId}::uuid, ${project.id}::uuid, ${chunk.id}::uuid, 'openai/text-embedding-3-small', 1536, ${`[${vectors[i]!.join(',')}]`}::vector)`;
      }
      const res = await search(t.apiKey, { query: 'refund policy' }).expect(200);
      expect(res.body.results[0].content).toBe('Indexed path refund policy');
    } finally {
      search_.embeddings = seeded;
    }
  });
});

describe('search access control', () => {
  it('never returns another organization’s content', async () => {
    const a = await tenant();
    const b = await tenant();
    await seedDocument(app, { projectId: a.project.id, sourceId: a.source.id, key: 'secret.txt', texts: ['confidential merger plans'] });
    for (const auth of [b.apiKey, b.admin]) {
      const body = auth === b.admin ? { query: 'confidential merger plans', project_id: b.project.id } : { query: 'confidential merger plans' };
      expect((await search(auth, body).expect(200)).body.results).toEqual([]);
    }
    // Naming the other organization's project is not found, not forbidden.
    await search(b.admin, { query: 'merger', project_id: a.project.id }).expect(404);
    await search(b.apiKey, { query: 'merger', project_id: a.project.id }).expect(404);
  });

  it('keeps projects of the same organization apart', async () => {
    const t = await tenant();
    const second = (await http.post('/v1/projects').set('Authorization', t.admin).send({ name: 'Second' }).expect(201)).body;
    const source2 = (
      await http
        .post('/v1/sources')
        .set('Authorization', t.admin)
        .send({ type: 's3', project_id: second.id, name: 'B2', config: { bucket: 'bucket-two', region: 'us-east-1' } })
        .expect(201)
    ).body;
    await seedDocument(app, { projectId: second.id, sourceId: source2.id, key: 'other.txt', texts: ['projectsecret words'] });
    expect((await search(t.apiKey, { query: 'projectsecret' }).expect(200)).body.results).toEqual([]);
    expect((await search(t.admin, { query: 'projectsecret', project_id: t.project.id }).expect(200)).body.results).toEqual([]);
    expect((await search(t.admin, { query: 'projectsecret', project_id: second.id }).expect(200)).body.results).toHaveLength(1);
  });

  it('requires dashboard users to name a project and the search scope on keys', async () => {
    const t = await tenant();
    await search(t.admin, { query: 'x' }).expect(400);
    const member = session(unique('user'), t.org, 'member');
    await search(member, { query: 'x', project_id: t.project.id }).expect(200);
    const noScope = (
      await http
        .post(`/v1/projects/${t.project.id}/api-keys`)
        .set('Authorization', t.admin)
        .send({ name: 'readonly', scopes: ['jobs:read'] })
        .expect(201)
    ).body;
    await search(`Bearer ${noScope.key}`, { query: 'x' }).expect(403);
    await http.post('/v1/search').send({ query: 'x' }).expect(401);
  });

  it.each([
    [{ query: '' }],
    [{ query: '   ' }],
    [{ query: 'x', top_k: 0 }],
    [{ query: 'x', top_k: 21 }],
    [{ query: 'x', filters: { source_ids: ['not-a-uuid'] } }],
    [{ query: 'x'.repeat(2001) }],
    [{}],
  ])('rejects invalid request %j', async (body) => {
    const t = await tenant();
    const res = await search(t.apiKey, body).expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('search operations', () => {
  it('records each search as usage', async () => {
    const t = await tenant();
    await search(t.apiKey, { query: 'one' }).expect(200);
    await search(t.apiKey, { query: 'two' }).expect(200);
    const usage = await http.get('/v1/usage').set('Authorization', session(unique('user'), t.org, 'admin')).query({ project_id: t.project.id }).expect(200);
    expect(usage.body.metrics.searches).toBe(2);
  });

  it('reports embedding provider failures as 503 with the standard error shape', async () => {
    const t = await tenant();
    const provider = app.get(EmbeddingProvider);
    const spy = vi.spyOn(provider, 'embed').mockRejectedValue(new (await import('../src/common/errors.js')).ApiError(503, 'embedding_unavailable', 'down'));
    try {
      const res = await search(t.apiKey, { query: 'x' }).expect(503);
      expect(res.body.error).toMatchObject({ code: 'embedding_unavailable', request_id: expect.stringMatching(/^req_/) });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('chat search', () => {
  it('searches the whole project and returns passages when no chat model is configured', async () => {
    const t = await tenant();
    await seedDocument(app, { projectId: t.project.id, sourceId: t.source.id, key: 'hr/refunds.pdf', title: 'Refund policy', texts: ['Customers may request a refund within 30 days of purchase.'] });
    const res = await http.post('/v1/search/chat').set('Authorization', t.apiKey).send({ query: 'refund within 30 days' }).expect(200);
    expect(res.body).toMatchObject({ mode: 'passages', answer: null, cited: [] });
    expect(res.body.results[0].source.title).toBe('Refund policy');
  });

  it('does not return another organization\'s documents', async () => {
    const a = await tenant();
    const b = await tenant();
    await seedDocument(app, { projectId: a.project.id, sourceId: a.source.id, key: 'x.txt', texts: ['The quokka secret phrase is violet.'] });
    const res = await http.post('/v1/search/chat').set('Authorization', b.apiKey).send({ query: 'quokka secret phrase' }).expect(200);
    expect(res.body.results).toEqual([]);
  });
});
