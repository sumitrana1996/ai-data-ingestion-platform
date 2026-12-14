import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryObjectStorage, ObjectStorage } from '../src/storage/object-storage.js';
import { MemoryOpsService } from '../src/memory/memory-ops.service.js';
import { seedDocument, session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];
let reflectApp: INestApplication;
let reflectHttp: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp({ MEMORY_BACKUP_KEEP: '2' }));
  ({ app: reflectApp, http: reflectHttp } = await startApp({ REFLECT_PROVIDER: 'fake' }));
});
afterAll(async () => {
  await app?.close();
  await reflectApp?.close();
});

const MEM = ['memory:read', 'memory:write'];
const rpc = (method: string, params?: object) => ({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });

async function tenant(client = http) {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = (await client.post('/v1/projects').set('Authorization', admin).send({ name: 'Brain' }).expect(201)).body;
  const key = async (name: string, scopes: string[] = MEM) =>
    `Bearer ${(await client.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', admin).send({ name, scopes }).expect(201)).body.key}`;
  const call = (auth: string, name: string, args: object) =>
    client.post('/v1/mcp').set('Authorization', auth).send(rpc('tools/call', { name, arguments: args })).expect(200);
  const result = async (auth: string, name: string, args: object) => (await call(auth, name, args)).body.result;
  return { admin, project, key, call, result, base: `/v1/projects/${project.id}/memory` };
}

describe('supersede and wrap-up', () => {
  it('replaces a fact, keeps history and recalls only the new one', async () => {
    const t = await tenant();
    const a = await t.key('a');
    const old = (await t.result(a, 'retain', { content: 'The API port is 3000.', context: 'config', tags: ['Deploy'] })).structuredContent;
    const next = (await t.result(a, 'supersede', { memory_id: old.id, content: 'The API port is 8080.', context: 'config changed' })).structuredContent;
    expect(next.replaced).toBe(old.id);
    const found = (await t.result(a, 'recall', { query: 'API port' })).structuredContent.memories;
    expect(found.map((m: { content: string }) => m.content)).toEqual(['The API port is 8080.']);
    expect(found[0].tags).toEqual(['deploy']); // inherited from the old fact
    const history = (await http.get(`${t.base}?status=SUPERSEDED`).set('Authorization', t.admin).expect(200)).body.data;
    expect(history).toHaveLength(1);
    // The replaced fact cannot be replaced again, and an identical text is refused.
    expect((await t.result(a, 'supersede', { memory_id: old.id, content: 'The API port is 9090.', context: 'again' })).isError).toBe(true);
    expect((await t.result(a, 'supersede', { memory_id: next.id, content: 'the api port is 8080.', context: 'same' })).isError).toBe(true);
  });

  it('keeps one status fact per project', async () => {
    const t = await tenant();
    const a = await t.key('a');
    const first = (await t.result(a, 'wrap_up', { project: 'Ingest', status: 'Memory bank design done, building next.' })).structuredContent;
    expect(first).toMatchObject({ created: true, replaced: null });
    expect((await t.result(a, 'wrap_up', { project: 'ingest', status: 'Memory bank design done, building next.' })).structuredContent).toMatchObject({ id: first.id, created: false });
    const second = (await t.result(a, 'wrap_up', { project: 'ingest', status: 'Memory bank shipped, docs next.' })).structuredContent;
    expect(second.replaced).toBe(first.id);
    const other = (await t.result(a, 'wrap_up', { project: 'other', status: 'Other project is idle for now.' })).structuredContent;
    expect(other.replaced).toBeNull();
    const status = (await t.result(a, 'recall', { query: 'status', tags: ['status', 'project:ingest'] })).structuredContent.memories;
    expect(status.map((m: { content: string }) => m.content)).toEqual(['Memory bank shipped, docs next.']);
  });
});

describe('document links', () => {
  it('returns linked documents with recall and rejects unknown ones', async () => {
    const t = await tenant();
    const a = await t.key('a', [...MEM, 'documents:read']);
    const src = (await http.post('/v1/sources').set('Authorization', t.admin).send({ type: 's3', project_id: t.project.id, name: 'handbook', config: { bucket: 'bucket-h', region: 'us-east-1' } }).expect(201)).body;
    const doc = await seedDocument(app, { projectId: t.project.id, sourceId: src.id, key: 'runbook.md', texts: ['Restart steps'], title: 'Runbook' });
    const saved = (await t.result(a, 'retain', { content: 'Restart the worker before the API.', context: 'runbook', document_ids: [doc.documentId] })).structuredContent;
    const hit = (await t.result(a, 'recall', { query: 'restart worker' })).structuredContent.memories[0];
    expect(hit.id).toBe(saved.id);
    expect(hit.documents).toEqual([{ id: doc.documentId, title: 'Runbook', source_id: src.id }]);
    const bad = await t.result(a, 'retain', { content: 'This points at nothing real.', context: 'test', document_ids: ['11111111-1111-4111-8111-111111111111'] });
    expect(bad.isError).toBe(true);
    // The map shows the link, and counts documents no fact points to.
    await seedDocument(app, { projectId: t.project.id, sourceId: src.id, key: 'other.md', texts: ['Other'] });
    const map = (await http.get(`${t.base}/map`).set('Authorization', t.admin).expect(200)).body;
    expect(map.edges.filter((e: { kind: string }) => e.kind === 'links')).toHaveLength(1);
    expect(map.nodes.map((n: { type: string }) => n.type).sort()).toEqual(['document', 'fact']);
    expect(map).toMatchObject({ documents_total: 2, documents_without_facts: 1 });
  });
});

describe('reflect', () => {
  it('is not offered unless a chat model is configured', async () => {
    const t = await tenant();
    const a = await t.key('a');
    const tools = (await http.post('/v1/mcp').set('Authorization', a).send(rpc('tools/list')).expect(200)).body.result.tools.map((x: { name: string }) => x.name);
    expect(tools).not.toContain('reflect');
  });

  it('composes an answer from recalled facts when configured', async () => {
    const t = await tenant(reflectHttp);
    const a = await t.key('a');
    await t.result(a, 'retain', { content: 'Backups run daily and keep 14 copies.', context: 'ops' });
    await t.result(a, 'retain', { content: 'Backups are stored in object storage.', context: 'ops' });
    const r = (await t.result(a, 'reflect', { question: 'How do backups work?' })).structuredContent;
    expect(r.answer).toContain('2 saved fact');
    expect(r.sources).toHaveLength(2);
    // With no facts the model is not called at all.
    const empty = await tenant(reflectHttp);
    const none = (await empty.result(await empty.key('b'), 'reflect', { question: 'anything at all' })).structuredContent;
    expect(none).toMatchObject({ sources: [], answer: 'No saved facts match this question.' });
  });
});

describe('registry, access log and dashboard API', () => {
  it('registers agents on first use, logs calls and lets an admin label the machine', async () => {
    const t = await tenant();
    const a = await t.key('laptop-claude');
    await t.result(a, 'retain', { content: 'Agent registry test fact.', context: 'registry' });
    await t.result(a, 'recall', { query: 'registry' });
    await t.result(a, 'retain', { content: 'x', context: 'general' }); // fails validation
    const agents = (await http.get(`${t.base}/agents`).set('Authorization', t.admin).expect(200)).body.data;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ name: 'laptop-claude', can_write: true, facts_saved: 1, key_revoked: false });
    expect(agents[0].last_seen_at).not.toBeNull();
    await http.patch(`${t.base}/agents/${agents[0].id}`).set('Authorization', t.admin).send({ machine: 'laptop' }).expect(200);
    expect((await http.get(`${t.base}/agents`).set('Authorization', t.admin)).body.data[0].machine).toBe('laptop');

    const log = (await http.get(`${t.base}/access-log`).set('Authorization', t.admin).expect(200)).body.data;
    expect(log.map((l: { tool: string }) => l.tool)).toEqual(['retain', 'recall', 'retain']);
    expect(log.find((l: { tool: string; query: string | null }) => l.tool === 'recall').query).toBe('registry');
    const problems = (await http.get(`${t.base}/access-log?problems=true`).set('Authorization', t.admin).expect(200)).body.data;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ ok: false, tool: 'retain' });
    // A fact's own text is never written to the log.
    expect(JSON.stringify(log)).not.toContain('Agent registry test fact');
  });

  it('creates an agent whose key works over MCP, and only for admins', async () => {
    const t = await tenant();
    const created = (await http.post(`${t.base}/agents`).set('Authorization', t.admin).send({ name: 'cursor', machine: 'desktop', can_write: false }).expect(201)).body;
    expect(created.key).toMatch(/^sk_/);
    const auth = `Bearer ${created.key}`;
    const tools = (await http.post('/v1/mcp').set('Authorization', auth).send(rpc('tools/list')).expect(200)).body.result.tools.map((x: { name: string }) => x.name);
    expect(tools).toContain('recall');
    expect(tools).not.toContain('retain');
    const member = session(unique('member'), 'x', 'member');
    await http.post(`${t.base}/agents`).set('Authorization', member).send({ name: 'nope' }).expect(403);
    await http.post(`${t.base}/agents`).set('Authorization', auth).send({ name: 'nope' }).expect(403);
  });

  it('lists, searches and forgets facts from the dashboard API', async () => {
    const t = await tenant();
    const a = await t.key('a');
    const id = (await t.result(a, 'retain', { content: 'Dashboard listing fact about llamas.', context: 'ui listing', tags: ['animals'] })).structuredContent.id;
    const list = (await http.get(`${t.base}?q=llamas&tag=animals`).set('Authorization', t.admin).expect(200)).body.data;
    expect(list.map((m: { id: string }) => m.id)).toEqual([id]);
    await http.delete(`${t.base}/facts/${id}`).set('Authorization', t.admin).expect(200);
    expect((await http.get(t.base).set('Authorization', t.admin).expect(200)).body.data).toEqual([]);
    // Another organization cannot see this project's memory.
    const outsider = session(unique('u'), unique('org'), 'admin');
    await http.get(t.base).set('Authorization', outsider).expect(404);
  });
});

describe('export, import, backup, brief and health', () => {
  it('round-trips a bank through export and import', async () => {
    const t = await tenant();
    const a = await t.key('a');
    await t.result(a, 'retain', { content: 'First exported fact here.', context: 'export', tags: ['x'] });
    const second = (await t.result(a, 'retain', { content: 'Second exported fact here.', context: 'export' })).structuredContent.id;
    await t.result(a, 'supersede', { memory_id: second, content: 'Second fact, corrected.', context: 'export' });
    const ndjson = (await http.get(`${t.base}/export`).set('Authorization', t.admin).expect(200)).text;
    expect(ndjson.trim().split('\n')).toHaveLength(3);

    const fresh = await tenant();
    const r = (await http.post(`${fresh.base}/import`).set('Authorization', fresh.admin).send({ ndjson }).expect(200)).body;
    expect(r).toEqual({ imported: 3, skipped: 0 });
    const again = (await http.post(`${fresh.base}/import`).set('Authorization', fresh.admin).send({ ndjson }).expect(200)).body;
    expect(again).toEqual({ imported: 0, skipped: 3 });
    const freshKey = await fresh.key('b');
    const found = (await fresh.result(freshKey, 'recall', { query: 'exported fact' })).structuredContent.memories;
    const texts = found.map((m: { content: string }) => m.content);
    expect(texts).toContain('Second fact, corrected.');
    expect(texts).not.toContain('Second exported fact here.'); // the replaced fact stays history
    await http.post(`${fresh.base}/import`).set('Authorization', fresh.admin).send({ ndjson: 'not json' }).expect(400);
  });

  it('backs up daily, keeps only the newest copies and writes a brief', async () => {
    const t = await tenant();
    const a = await t.key('a');
    await t.result(a, 'wrap_up', { project: 'ingest', status: 'Backups are being tested right now.' });
    await t.result(a, 'retain', { content: 'Briefs list what was added today.', context: 'brief' });
    const ops = app.get(MemoryOpsService);
    const storage = app.get(ObjectStorage) as InMemoryObjectStorage;
    for (const day of ['2026-12-10', '2026-12-11', '2026-12-12']) await ops.backup(t.project.organizationId ?? (await orgOf(t)), t.project.id, new Date(`${day}T04:00:00Z`));
    const keys = [...storage.objects.keys()].filter((k) => k.includes(t.project.id)).sort();
    expect(keys.map((k) => k.slice(-17))).toEqual(['2026-12-11.ndjson', '2026-12-12.ndjson']);

    const summary = await ops.runDaily(new Date());
    expect(summary.backups).toBeGreaterThanOrEqual(1);
    expect(summary.briefs).toBeGreaterThanOrEqual(1);
    expect((await ops.runDaily(new Date())).backups).toBe(0); // idempotent within a day

    const brief = (await http.get(`${t.base}/brief`).set('Authorization', t.admin).expect(200)).body;
    expect(brief.body).toContain('Backups are being tested right now.');
    expect(brief.body).toContain('Briefs list what was added today.');
    const viaMcp = (await t.result(a, 'get_brief', {})).structuredContent;
    expect(viaMcp.brief).toContain('Recall brief for');
  });

  it('reports health and flags a missing backup', async () => {
    const t = await tenant();
    const a = await t.key('a');
    expect((await http.get(`${t.base}/health`).set('Authorization', t.admin).expect(200)).body).toMatchObject({ status: 'ok', facts: 0 });
    await t.result(a, 'retain', { content: 'Health check needs a fact.', context: 'health' });
    await t.result(a, 'recall', { query: 'health' });
    const before = (await http.get(`${t.base}/health`).set('Authorization', t.admin).expect(200)).body;
    expect(before.status).toBe('attention');
    expect(before.issues[0]).toContain('No backup');
    expect(before.facts).toBe(1);
    expect(before.calls_24h).toBe(2);
    expect(before.recall_p50_ms).not.toBeNull();
    await http.post(`${t.base}/jobs/run`).set('Authorization', t.admin).expect(200);
    const after = (await http.get(`${t.base}/health`).set('Authorization', t.admin).expect(200)).body;
    expect(after).toMatchObject({ status: 'ok', last_backup_facts: 1 });
  });
});

async function orgOf(t: { project: { id: string } }): Promise<string> {
  const { PrismaService } = await import('../src/prisma/prisma.service.js');
  return (await app.get(PrismaService).project.findUniqueOrThrow({ where: { id: t.project.id } })).organizationId;
}
