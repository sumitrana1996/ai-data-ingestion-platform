import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDocument, session, startApp, unique } from './helpers.js';

/**
 * Opt-in check against the real OpenAI embeddings API (costs a fraction of a cent).
 * Run with: OPENAI_E2E_KEY=sk-... pnpm vitest run test/openai-e2e.test.ts
 */
const key = process.env['OPENAI_E2E_KEY'];

describe.skipIf(!key)('search with real OpenAI embeddings', () => {
  let app: INestApplication;
  let http: Awaited<ReturnType<typeof startApp>>['http'];
  beforeAll(async () => {
    ({ app, http } = await startApp({ EMBEDDINGS_PROVIDER: 'openai', OPENAI_API_KEY: key!, EMBEDDING_DIMENSIONS: '1536' }));
  });
  afterAll(async () => {
    await app?.close();
  });

  it('finds a passage by meaning when the question shares no keywords with it', async () => {
    const admin = session(unique('user'), unique('org'), 'admin');
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'E2E' }).expect(201)).body;
    const source = (await http.post('/v1/sources').set('Authorization', admin).send({ type: 'upload', project_id: project.id, name: 'Files' }).expect(201)).body;
    await seedDocument(app, { projectId: project.id, sourceId: source.id, key: 'refunds', title: 'Refunds', texts: ['Customers may return any purchase within thirty days and receive their payment back in full.'], withEmbeddings: true });
    await seedDocument(app, { projectId: project.id, sourceId: source.id, key: 'travel', title: 'Travel', texts: ['Employees book flights through the corporate portal and keep every boarding pass.'], withEmbeddings: true });
    await seedDocument(app, { projectId: project.id, sourceId: source.id, key: 'security', title: 'Security', texts: ['Rotate your laptop disk encryption recovery key once a year.'], withEmbeddings: true });

    const res = await http.post('/v1/search').set('Authorization', admin).send({ project_id: project.id, query: 'how do I get my money back?', top_k: 3 }).expect(200);
    expect(res.body.results[0].source.title).toBe('Refunds');
  }, 60_000);
});
