import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, startApp, unique } from './helpers.js';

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
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Brain' }).expect(201)).body;
  const key = async (name: string, scopes: string[]) => {
    const res = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', admin).send({ name, scopes }).expect(201)).body;
    return `Bearer ${res.key}` as string;
  };
  return { admin, project, key };
}

const rpc = (method: string, params?: object) => ({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });
const call = (auth: string, name: string, args: object, path = '/v1/mcp') =>
  http.post(path).set('Authorization', auth).send(rpc('tools/call', { name, arguments: args }));
const MEM = ['memory:read', 'memory:write'];

describe('memory over MCP', () => {
  it('offers memory tools only to keys with the memory scopes', async () => {
    const t = await tenant();
    const names = async (auth: string) =>
      (await http.post('/v1/mcp').set('Authorization', auth).send(rpc('tools/list')).expect(200)).body.result.tools.map((x: { name: string }) => x.name);
    expect(await names(await t.key('docs', ['documents:read', 'search:query']))).toEqual(['search', 'get_document', 'list_documents', 'list_sources']);
    expect(await names(await t.key('reader', ['memory:read']))).toEqual(['recall', 'get_brief']);
    expect(await names(await t.key('brain', MEM))).toEqual(['retain', 'recall', 'forget', 'supersede', 'wrap_up', 'get_brief']);
    // Memory is project-wide: the per-connector endpoint never offers it.
  });

  it('retains a fact and recalls it from another agent of the same project', async () => {
    const t = await tenant();
    const a = await t.key('laptop', MEM);
    const b = await t.key('desktop', MEM);
    const saved = (await call(a, 'retain', { content: 'The test phrase is purple octopus.', context: 'cross-machine test', tags: ['Test'] }).expect(200)).body.result;
    expect(saved.isError).toBe(false);
    expect(saved.structuredContent.created).toBe(true);
    const found = (await call(b, 'recall', { query: 'what is the purple octopus' }).expect(200)).body.result.structuredContent.memories;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: saved.structuredContent.id, context: 'cross-machine test', tags: ['test'] });
    expect(found[0].saved_by).toMatch(/^api_key:/);
  });

  it('returns the existing fact when the same fact is retained twice', async () => {
    const t = await tenant();
    const a = await t.key('a', MEM);
    const args = { content: 'Staging runs on port 8080.', context: 'deploy notes' };
    const first = (await call(a, 'retain', args).expect(200)).body.result.structuredContent;
    const second = (await call(a, 'retain', { ...args, content: '  staging runs on PORT 8080. ' }).expect(200)).body.result.structuredContent;
    expect(second).toMatchObject({ id: first.id, created: false });
    const all = (await call(a, 'recall', { query: 'staging port' }).expect(200)).body.result.structuredContent.memories;
    expect(all).toHaveLength(1);
  });

  it('rejects generic contexts, transcripts and long content with a tool error', async () => {
    const t = await tenant();
    const a = await t.key('a', MEM);
    for (const args of [
      { content: 'A perfectly fine fact here.', context: 'general' },
      { content: 'User: hello there\nAssistant: hi, how can I help', context: 'chat' },
      { content: 'x'.repeat(700), context: 'dump' },
    ]) {
      const r = (await call(a, 'retain', args).expect(200)).body.result;
      expect(r.isError).toBe(true);
    }
  });

  it('reports similar existing facts so the agent can resolve a contradiction', async () => {
    const t = await tenant();
    const a = await t.key('a', MEM);
    await call(a, 'retain', { content: 'Primary database is Postgres 16.', context: 'architecture' }).expect(200);
    const r = (await call(a, 'retain', { content: 'Primary database is Postgres 17.', context: 'architecture' }).expect(200)).body.result.structuredContent;
    expect(r.created).toBe(true);
    expect(r.similar.map((s: { content: string }) => s.content)).toEqual(['Primary database is Postgres 16.']);
  });

  it('filters recall by tag and keeps projects apart', async () => {
    const t = await tenant();
    const other = await tenant();
    const a = await t.key('a', MEM);
    const o = await other.key('o', MEM);
    await call(a, 'retain', { content: 'Alpha release is planned for March.', context: 'roadmap', tags: ['project:alpha'] }).expect(200);
    await call(a, 'retain', { content: 'Beta release is planned for June.', context: 'roadmap', tags: ['project:beta'] }).expect(200);
    await call(o, 'retain', { content: 'Gamma release is planned for May.', context: 'roadmap' }).expect(200);
    const only = (await call(a, 'recall', { query: 'release planned', tags: ['project:beta'] }).expect(200)).body.result.structuredContent.memories;
    expect(only.map((m: { content: string }) => m.content)).toEqual(['Beta release is planned for June.']);
    const mine = (await call(a, 'recall', { query: 'release planned' }).expect(200)).body.result.structuredContent.memories;
    expect(mine).toHaveLength(2);
  });

  it('forgets a fact, and not another project\'s fact', async () => {
    const t = await tenant();
    const other = await tenant();
    const a = await t.key('a', MEM);
    const o = await other.key('o', MEM);
    const id = (await call(a, 'retain', { content: 'Remove me from the bank soon.', context: 'cleanup' }).expect(200)).body.result.structuredContent.id;
    expect((await call(o, 'forget', { memory_id: id }).expect(200)).body.result.isError).toBe(true);
    expect((await call(a, 'forget', { memory_id: id }).expect(200)).body.result.structuredContent.forgotten).toBe(true);
    expect((await call(a, 'forget', { memory_id: id }).expect(200)).body.result.isError).toBe(true);
    expect((await call(a, 'recall', { query: 'remove bank' }).expect(200)).body.result.structuredContent.memories).toEqual([]);
    // A deleted fact can be saved again.
    expect((await call(a, 'retain', { content: 'Remove me from the bank soon.', context: 'cleanup' }).expect(200)).body.result.structuredContent.created).toBe(true);
  });

  it('refuses write tools to a read-only key and memory to a key with no memory or document scope', async () => {
    const t = await tenant();
    const reader = await t.key('reader', ['memory:read']);
    const r = (await call(reader, 'retain', { content: 'Should not be saved at all.', context: 'nope' }).expect(200)).body.error;
    expect(r.code).toBe(-32602);
    const none = await t.key('none', ['projects:read']);
    await http.post('/v1/mcp').set('Authorization', none).send(rpc('tools/list')).expect(403);
  });

  it('does not offer memory on a per-connector endpoint', async () => {
    const t = await tenant();
    const src = (await http.post('/v1/sources').set('Authorization', t.admin).send({ type: 's3', project_id: t.project.id, name: 'docs-bucket', config: { bucket: 'bucket-docs', region: 'us-east-1' } }).expect(201)).body;
    const k = await t.key('all', [...MEM, 'documents:read', 'search:query']);
    const tools = (await http.post(`/v1/mcp/sources/${src.id}`).set('Authorization', k).send(rpc('tools/list')).expect(200)).body.result.tools.map((x: { name: string }) => x.name);
    expect(tools).toEqual(['search', 'get_document', 'list_documents']);
  });
});
