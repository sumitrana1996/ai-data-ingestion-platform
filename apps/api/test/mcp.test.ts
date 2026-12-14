import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp());
});
afterAll(async () => {
  await app?.close();
});

async function tenant(scopes?: string[]) {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Docs' }).expect(201)).body;
  const mkSource = async (name: string) =>
    (
      await http
        .post('/v1/sources')
        .set('Authorization', admin)
        .send({ type: 's3', project_id: project.id, name, config: { bucket: `bucket-${name}`, region: 'us-east-1' } })
        .expect(201)
    ).body;
  const sourceA = await mkSource('alpha');
  const sourceB = await mkSource('beta');
  const keyRes = (
    await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', admin).send({ name: 'agent', ...(scopes ? { scopes } : {}) }).expect(201)
  ).body;
  return { admin, project, sourceA, sourceB, keyId: keyRes.id as string, apiKey: `Bearer ${keyRes.key}` };
}

const rpc = (id: number, method: string, params?: object) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const post = (path: string, auth: string | null, body: unknown) => {
  const r = http.post(path).set('Content-Type', 'application/json');
  return auth ? r.set('Authorization', auth).send(body as object) : r.send(body as object);
};
const call = (path: string, auth: string, name: string, args: object) =>
  post(path, auth, rpc(1, 'tools/call', { name, arguments: args }));

describe('MCP protocol', () => {
  it('initializes, negotiates the protocol version and lists tools', async () => {
    const t = await tenant();
    const init = await post('/v1/mcp', t.apiKey, rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } })).expect(200);
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} } });
    const unknown = await post('/v1/mcp', t.apiKey, rpc(2, 'initialize', { protocolVersion: '1999-01-01' })).expect(200);
    expect(unknown.body.result.protocolVersion).toBe('2025-06-18');

    const all = await post('/v1/mcp', t.apiKey, rpc(3, 'tools/list')).expect(200);
    expect(all.body.result.tools.map((x: { name: string }) => x.name)).toEqual(['search', 'get_document', 'list_documents', 'list_sources']);
    const perSource = await post(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, rpc(3, 'tools/list')).expect(200);
    const names = perSource.body.result.tools.map((x: { name: string }) => x.name);
    expect(names).toEqual(['search', 'get_document', 'list_documents']);
    // A per-connector endpoint cannot be pointed at another source.
    expect(perSource.body.result.tools[0].inputSchema.properties.source_id).toBeUndefined();
  });

  it('acknowledges notifications with 202 and answers ping', async () => {
    const t = await tenant();
    await post('/v1/mcp', t.apiKey, { jsonrpc: '2.0', method: 'notifications/initialized' }).expect(202);
    expect((await post('/v1/mcp', t.apiKey, rpc(9, 'ping')).expect(200)).body.result).toEqual({});
  });

  it('rejects malformed messages and unknown methods', async () => {
    const t = await tenant();
    expect((await post('/v1/mcp', t.apiKey, { hello: 'world' }).expect(400)).body.error.code).toBe(-32600);
    await post('/v1/mcp', t.apiKey, [rpc(1, 'ping')]).expect(400);
    expect((await post('/v1/mcp', t.apiKey, rpc(1, 'resources/list')).expect(200)).body.error.code).toBe(-32601);
  });

  it('offers no SSE stream or session: GET and DELETE are 405', async () => {
    const t = await tenant();
    const res = await http.get('/v1/mcp').set('Authorization', t.apiKey).expect(405);
    expect(res.headers['allow']).toBe('POST');
    await http.get(`/v1/mcp/sources/${t.sourceA.id}`).set('Authorization', t.apiKey).expect(405);
    await http.delete('/v1/mcp').set('Authorization', t.apiKey).expect(405);
  });
});

describe('MCP authentication', () => {
  it('rejects a missing token', async () => {
    const t = await tenant();
    await post('/v1/mcp', null, rpc(1, 'tools/list')).expect(401);
    await post(`/v1/mcp/sources/${t.sourceA.id}`, null, rpc(1, 'tools/list')).expect(401);
  });

  it('rejects an unknown, malformed or non-bearer credential', async () => {
    const t = await tenant();
    await post('/v1/mcp', 'Bearer sk_live_doesnotexist', rpc(1, 'tools/list')).expect(401);
    await post('/v1/mcp', 'Bearer garbage', rpc(1, 'tools/list')).expect(401);
    await post('/v1/mcp', `Basic ${t.apiKey.slice(7)}`, rpc(1, 'tools/list')).expect(401);
  });

  it('rejects a revoked key', async () => {
    const t = await tenant();
    await post('/v1/mcp', t.apiKey, rpc(1, 'ping')).expect(200);
    await http.delete(`/v1/projects/${t.project.id}/api-keys/${t.keyId}`).set('Authorization', t.admin).expect(200);
    await post('/v1/mcp', t.apiKey, rpc(1, 'ping')).expect(401);
  });

  it('rejects dashboard sessions: MCP is for API keys', async () => {
    const t = await tenant();
    await post('/v1/mcp', t.admin, rpc(1, 'ping')).expect(403);
    await post(`/v1/mcp/sources/${t.sourceA.id}`, t.admin, rpc(1, 'ping')).expect(403);
  });

  it('rejects keys without the search or documents scope', async () => {
    const noSearch = await tenant(['documents:read']);
    await post('/v1/mcp', noSearch.apiKey, rpc(1, 'ping')).expect(403);
    const noDocs = await tenant(['search:query']);
    await post('/v1/mcp', noDocs.apiKey, rpc(1, 'ping')).expect(403);
  });

  it('does not let a key reach a source in another organization or project (404, not 403)', async () => {
    const mine = await tenant();
    const theirs = await tenant();
    await post(`/v1/mcp/sources/${theirs.sourceA.id}`, mine.apiKey, rpc(1, 'tools/list')).expect(404);

    // A second project in the same organization is also out of reach for a key bound to the first.
    const other = (await http.post('/v1/projects').set('Authorization', mine.admin).send({ name: 'Other' }).expect(201)).body;
    const foreign = (
      await http
        .post('/v1/sources')
        .set('Authorization', mine.admin)
        .send({ type: 's3', project_id: other.id, name: 'foreign', config: { bucket: 'foreign-bucket', region: 'us-east-1' } })
        .expect(201)
    ).body;
    await post(`/v1/mcp/sources/${foreign.id}`, mine.apiKey, rpc(1, 'tools/list')).expect(404);
    await post('/v1/mcp/sources/not-a-uuid', mine.apiKey, rpc(1, 'tools/list')).expect(400);
  });
});

describe('MCP tools', () => {
  async function seeded() {
    const t = await tenant();
    const a = await seedDocument(app, { projectId: t.project.id, sourceId: t.sourceA.id, key: 'a/refunds.txt', title: 'Refunds', texts: ['Refunds are issued within 30 days.', 'Contact billing for refunds.'] });
    const b = await seedDocument(app, { projectId: t.project.id, sourceId: t.sourceB.id, key: 'b/refunds.txt', title: 'Beta refunds', texts: ['Beta refunds take 60 days.'] });
    return { ...t, a, b };
  }
  interface Hit {
  source: { source_id: string };
}
interface Out {
  results: Hit[];
  sources: { name: string }[];
  documents: { id: string }[];
  next_cursor: string | null;
  title: string;
  external_id: string;
  truncated: boolean;
  content: string;
}
const data = (res: { body: { result: { structuredContent: unknown } } }) => res.body.result.structuredContent as Out;

  it('search on a connector endpoint only returns that connector', async () => {
    const t = await seeded();
    const res = await call(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, 'search', { query: 'refunds', top_k: 10 }).expect(200);
    const hits = data(res).results;
    expect(hits.length).toBeGreaterThan(0);
    expect(new Set(hits.map((h: Hit) => h.source.source_id))).toEqual(new Set([t.sourceA.id]));
  });

  it('the connector endpoint ignores a source_id argument that points elsewhere', async () => {
    const t = await seeded();
    const res = await call(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, 'search', { query: 'refunds', source_id: t.sourceB.id }).expect(200);
    expect(data(res).results.every((h: Hit) => h.source.source_id === t.sourceA.id)).toBe(true);
  });

  it('the project endpoint spans sources and can filter by source_id', async () => {
    const t = await seeded();
    const all = data(await call('/v1/mcp', t.apiKey, 'search', { query: 'refunds', top_k: 10 }).expect(200)).results;
    expect(new Set(all.map((h: Hit) => h.source.source_id))).toEqual(new Set([t.sourceA.id, t.sourceB.id]));
    const onlyB = data(await call('/v1/mcp', t.apiKey, 'search', { query: 'refunds', source_id: t.sourceB.id }).expect(200)).results;
    expect(new Set(onlyB.map((h: Hit) => h.source.source_id))).toEqual(new Set([t.sourceB.id]));
    const sources = data(await call('/v1/mcp', t.apiKey, 'list_sources', {}).expect(200)).sources;
    expect(sources.map((s: { name: string }) => s.name).sort()).toEqual(['alpha', 'beta']);
  });

  it('never returns another organization’s content, even with its ids', async () => {
    const mine = await seeded();
    const theirs = await seeded();
    const res = await call('/v1/mcp', mine.apiKey, 'search', { query: 'refunds', source_id: theirs.sourceA.id, top_k: 20 }).expect(200);
    expect(data(res).results).toEqual([]);
    const doc = await call('/v1/mcp', mine.apiKey, 'get_document', { document_id: theirs.a.documentId }).expect(200);
    expect(doc.body.result.isError).toBe(true);
    const list = data(await call('/v1/mcp', mine.apiKey, 'list_documents', { source_id: theirs.sourceA.id }).expect(200));
    expect(list.documents).toEqual([]);
  });

  it('get_document returns the full text, and respects the connector scope', async () => {
    const t = await seeded();
    const ok = data(await call(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, 'get_document', { document_id: t.a.documentId }).expect(200));
    expect(ok).toMatchObject({ title: 'Refunds', external_id: 'a/refunds.txt', truncated: false });
    expect(ok.content).toBe('Refunds are issued within 30 days.\n\nContact billing for refunds.');
    const wrongSource = await call(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, 'get_document', { document_id: t.b.documentId }).expect(200);
    expect(wrongSource.body.result).toMatchObject({ isError: true });
  });

  it('list_documents paginates within the connector', async () => {
    const t = await seeded();
    await seedDocument(app, { projectId: t.project.id, sourceId: t.sourceA.id, key: 'a/second.txt', texts: ['two'] });
    const path = `/v1/mcp/sources/${t.sourceA.id}`;
    const first = data(await call(path, t.apiKey, 'list_documents', { limit: 1 }).expect(200));
    expect(first.documents).toHaveLength(1);
    expect(first.next_cursor).toBeTruthy();
    const second = data(await call(path, t.apiKey, 'list_documents', { limit: 1, cursor: first.next_cursor }).expect(200));
    expect(second.documents).toHaveLength(1);
    expect(second.documents[0]?.id).not.toBe(first.documents[0]?.id);
    expect(second.next_cursor).toBeNull();
  });

  it('reports bad arguments and unknown tools without leaking anything', async () => {
    const t = await seeded();
    const bad = await call('/v1/mcp', t.apiKey, 'search', { query: '' }).expect(200);
    expect(bad.body.result.isError).toBe(true);
    const unknown = await call('/v1/mcp', t.apiKey, 'drop_tables', {}).expect(200);
    expect(unknown.body.error.code).toBe(-32602);
    // list_sources does not exist on a connector endpoint.
    expect((await call(`/v1/mcp/sources/${t.sourceA.id}`, t.apiKey, 'list_sources', {}).expect(200)).body.error.code).toBe(-32602);
  });

  it('counts searches in usage like the REST search endpoint', async () => {
    const t = await seeded();
    await call('/v1/mcp', t.apiKey, 'search', { query: 'refunds' }).expect(200);
    const usage = await http.get('/v1/usage').set('Authorization', t.admin).query({ project_id: t.project.id }).expect(200);
    expect(usage.body.metrics.searches).toBe(1);
  });
});
