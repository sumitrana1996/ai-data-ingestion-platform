import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const SECRET = 'The merger codename is zebrafish quartz.';
const OPEN = 'The office wifi password rotates quarterly, see zebrafish notes.';

/**
 * An organization with an admin, two members (alice is allowed in, bob is not), an open source and a
 * restricted source, and an API key. Both sources hold a chunk that matches the query "zebrafish".
 */
async function setup() {
  const org = unique('org');
  const admin = session(unique('admin'), org, 'admin');
  const alice = session(unique('alice'), org, 'member');
  const bob = session(unique('bob'), org, 'member');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Docs' }).expect(201)).body;
  const mk = async (name: string) =>
    (
      await http
        .post('/v1/sources')
        .set('Authorization', admin)
        .send({ type: 's3', project_id: project.id, name, config: { bucket: `bucket-${name}`, region: 'us-east-1' } })
        .expect(201)
    ).body;
  const open = await mk('open');
  const secret = await mk('secret');

  // Make every user known, then look up their ids.
  for (const s of [alice, bob]) await http.get('/v1/projects').set('Authorization', s).expect(200);
  const members = (await http.get('/v1/members').set('Authorization', admin).expect(200)).body.data as { user_id: string; role: string }[];
  const prisma = app.get(PrismaService);
  const idOf = async (auth: string) => {
    const clerk = /user:([^|]+)\|/.exec(auth)![1]!;
    return (await prisma.user.findUniqueOrThrow({ where: { clerkUserId: clerk } })).id;
  };
  expect(members.length).toBe(3);
  const aliceId = await idOf(alice);
  const bobId = await idOf(bob);

  const openDoc = await seedDocument(app, { projectId: project.id, sourceId: open.id, key: 'open.txt', title: 'Open doc', texts: [OPEN] });
  const secretDoc = await seedDocument(app, { projectId: project.id, sourceId: secret.id, key: 'secret.txt', title: 'Secret doc', texts: [SECRET] });

  const keyRes = (
    await http
      .post(`/v1/projects/${project.id}/api-keys`)
      .set('Authorization', admin)
      .send({ name: 'agent', scopes: ['projects:read', 'sources:read', 'jobs:read', 'documents:read', 'search:query', 'memory:read', 'memory:write'] })
      .expect(201)
  ).body;
  const apiKey = `Bearer ${keyRes.key}`;

  const t = { org, admin, alice, bob, aliceId, bobId, project, open, secret, openDoc, secretDoc, apiKey };
  return t;
}

type T = Awaited<ReturnType<typeof setup>>;

function restrict(t: T, memberIds: string[]) {
  return http
    .put(`/v1/sources/${t.secret.id}/access`)
    .set('Authorization', t.admin)
    .send({ visibility: 'restricted', member_ids: memberIds });
}

const search = (auth: string, project: string, body: object = {}) =>
  http.post('/v1/search').set('Authorization', auth).send({ query: 'zebrafish', project_id: project, top_k: 10, ...body });
const chat = (auth: string, project: string) =>
  http.post('/v1/search/chat').set('Authorization', auth).send({ query: 'zebrafish', project_id: project });
const contents = (res: { body: { results: { content: string }[] } }) => res.body.results.map((r) => r.content);

const rpc = (name: string, args: object) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const mcp = (path: string, auth: string, name: string, args: object = {}) =>
  http.post(path).set('Authorization', auth).set('Content-Type', 'application/json').send(rpc(name, args));
const mcpData = (res: { body: { result: { structuredContent?: unknown; content: { text: string }[]; isError?: boolean } } }) =>
  (res.body.result.structuredContent ?? JSON.parse(res.body.result.content[0]!.text)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('default: a source is visible to the whole project', () => {
  it('new sources are project-visible and everyone retrieves them', async () => {
    const t = await setup();
    expect(t.secret.visibility).toBe('project');
    for (const who of [t.admin, t.alice, t.bob, t.apiKey]) {
      const res = await search(who, t.project.id).expect(200);
      expect(contents(res)).toEqual(expect.arrayContaining([SECRET, OPEN]));
    }
  });
});

describe('managing access', () => {
  it('lets an admin restrict a source to chosen members and read the setting back', async () => {
    const t = await setup();
    const res = await restrict(t, [t.aliceId]).expect(200);
    expect(res.body).toMatchObject({ visibility: 'restricted', members: [{ user_id: t.aliceId, role: 'member' }] });
    const got = await http.get(`/v1/sources/${t.secret.id}/access`).set('Authorization', t.admin).expect(200);
    expect(got.body.members.map((m: { user_id: string }) => m.user_id)).toEqual([t.aliceId]);
    expect((await http.get(`/v1/sources/${t.secret.id}`).set('Authorization', t.admin).expect(200)).body.visibility).toBe('restricted');
  });

  it('replaces the member list on each save and clears it when the source goes back to project', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId, t.bobId]).expect(200);
    const second = await restrict(t, [t.bobId]).expect(200);
    expect(second.body.members.map((m: { user_id: string }) => m.user_id)).toEqual([t.bobId]);
    const back = await http.put(`/v1/sources/${t.secret.id}/access`).set('Authorization', t.admin).send({ visibility: 'project', member_ids: [t.bobId] }).expect(200);
    expect(back.body).toMatchObject({ visibility: 'project', members: [] });
  });

  it('rejects users who are not members of the organization', async () => {
    const t = await setup();
    const other = await setup();
    const res = await restrict(t, [other.aliceId]).expect(400);
    expect(res.body.error.message).toContain(other.aliceId);
    // Nothing changed.
    expect((await http.get(`/v1/sources/${t.secret.id}`).set('Authorization', t.admin).expect(200)).body.visibility).toBe('project');
  });

  it('is for admins only: members and API keys cannot read or change access', async () => {
    const t = await setup();
    await http.put(`/v1/sources/${t.open.id}/access`).set('Authorization', t.alice).send({ visibility: 'restricted' }).expect(403);
    await http.put(`/v1/sources/${t.open.id}/access`).set('Authorization', t.apiKey).send({ visibility: 'restricted' }).expect(403);
    await http.get(`/v1/sources/${t.open.id}/access`).set('Authorization', t.alice).expect(403);
    await http.put(`/v1/sources/${t.open.id}/access`).set('Authorization', t.admin).send({ visibility: 'secret' }).expect(400);
  });

  it('does not reach into another organization', async () => {
    const t = await setup();
    const other = await setup();
    await http.put(`/v1/sources/${t.secret.id}/access`).set('Authorization', other.admin).send({ visibility: 'restricted' }).expect(404);
  });

  it('writes an audit entry', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const logs = (await http.get('/v1/audit-logs').set('Authorization', t.admin).expect(200)).body.data as { action: string }[];
    expect(logs.map((l) => l.action)).toContain('source.access.update');
  });
});

describe('search, chat answers and citations', () => {
  it('returns restricted content only to listed members and to admins', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);

    expect(contents(await search(t.alice, t.project.id).expect(200))).toEqual(expect.arrayContaining([SECRET, OPEN]));
    expect(contents(await search(t.admin, t.project.id).expect(200))).toEqual(expect.arrayContaining([SECRET, OPEN]));

    const bobHits = await search(t.bob, t.project.id).expect(200);
    expect(contents(bobHits)).toEqual([OPEN]);
    expect(JSON.stringify(bobHits.body)).not.toContain('zebrafish quartz');
    expect(JSON.stringify(bobHits.body)).not.toContain(t.secretDoc.documentId);
  });

  it('never returns restricted content to an API key, even one in the same project', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const res = await search(t.apiKey, t.project.id).expect(200);
    expect(contents(res)).toEqual([OPEN]);
  });

  it('keeps hidden sources out even when the caller names them in a filter', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const res = await search(t.bob, t.project.id, { filters: { source_ids: [t.secret.id] } }).expect(200);
    expect(res.body.results).toEqual([]);
    const byType = await search(t.bob, t.project.id, { filters: { source_types: ['s3'] } }).expect(200);
    expect(contents(byType)).toEqual([OPEN]);
  });

  it('keeps hidden passages out of chat answers and their citations', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const bob = (await chat(t.bob, t.project.id).expect(200)).body;
    expect(bob.results.map((r: { content: string }) => r.content)).toEqual([OPEN]);
    expect(JSON.stringify(bob)).not.toContain('quartz');
    const alice = (await chat(t.alice, t.project.id).expect(200)).body;
    expect(alice.results.map((r: { content: string }) => r.content)).toEqual(expect.arrayContaining([SECRET, OPEN]));
  });

  it('takes effect immediately when access is granted and revoked', async () => {
    const t = await setup();
    await restrict(t, []).expect(200);
    expect(contents(await search(t.bob, t.project.id).expect(200))).toEqual([OPEN]);
    await restrict(t, [t.bobId]).expect(200);
    expect(contents(await search(t.bob, t.project.id).expect(200))).toEqual(expect.arrayContaining([SECRET]));
    await restrict(t, []).expect(200);
    expect(contents(await search(t.bob, t.project.id).expect(200))).toEqual([OPEN]);
    await http.put(`/v1/sources/${t.secret.id}/access`).set('Authorization', t.admin).send({ visibility: 'project' }).expect(200);
    expect(contents(await search(t.bob, t.project.id).expect(200))).toEqual(expect.arrayContaining([SECRET, OPEN]));
  });
});

describe('sources, documents and jobs', () => {
  it('hides a restricted source from members who are not listed (404, not 403)', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);

    const names = async (auth: string) =>
      ((await http.get('/v1/sources').set('Authorization', auth).query({ project_id: t.project.id }).expect(200)).body.data as { name: string }[]).map((s) => s.name);
    expect(await names(t.bob)).toEqual(['open']);
    expect(await names(t.apiKey)).toEqual(['open']);
    expect(await names(t.alice)).toEqual(['open', 'secret']);
    expect(await names(t.admin)).toEqual(['open', 'secret']);

    await http.get(`/v1/sources/${t.secret.id}`).set('Authorization', t.bob).expect(404);
    await http.get(`/v1/sources/${t.secret.id}`).set('Authorization', t.apiKey).expect(404);
    await http.get(`/v1/sources/${t.secret.id}`).set('Authorization', t.alice).expect(200);
    // Members cannot start syncs at all since the member view change (403 before any source lookup).
    await http.post(`/v1/sources/${t.secret.id}/sync`).set('Authorization', t.bob).expect(403);
  });

  it('hides the documents of a restricted source', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const titles = async (auth: string) =>
      ((await http.get('/v1/documents').set('Authorization', auth).query({ project_id: t.project.id }).expect(200)).body.data as { title: string }[]).map((d) => d.title).sort();
    expect(await titles(t.bob)).toEqual(['Open doc']);
    expect(await titles(t.apiKey)).toEqual(['Open doc']);
    expect(await titles(t.alice)).toEqual(['Open doc', 'Secret doc']);
  });

  it('hides the jobs of a restricted source', async () => {
    const t = await setup();
    await http.post(`/v1/sources/${t.secret.id}/sync`).set('Authorization', t.admin).expect(202);
    const job = (await http.get('/v1/jobs').set('Authorization', t.admin).query({ project_id: t.project.id }).expect(200)).body.data[0];
    expect(job).toBeTruthy();
    await restrict(t, [t.aliceId]).expect(200);
    const list = async (auth: string) => (await http.get('/v1/jobs').set('Authorization', auth).query({ project_id: t.project.id }).expect(200)).body.data;
    expect(await list(t.bob)).toEqual([]);
    expect((await list(t.alice)).length).toBe(1);
    await http.get(`/v1/jobs/${job.id}`).set('Authorization', t.bob).expect(404);
    await http.get(`/v1/jobs/${job.id}`).set('Authorization', t.alice).expect(200);
  });
});

describe('MCP retrieval', () => {
  it('never shows a restricted source through search, get_document, list_documents or list_sources', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);

    const found = mcpData(await mcp('/v1/mcp', t.apiKey, 'search', { query: 'zebrafish', top_k: 10 }).expect(200));
    expect((found.results as { content: string }[]).map((r) => r.content)).toEqual([OPEN]);

    const hidden = await mcp('/v1/mcp', t.apiKey, 'get_document', { document_id: t.secretDoc.documentId }).expect(200);
    expect(hidden.body.result.isError).toBe(true);
    expect(JSON.stringify(hidden.body)).not.toContain('quartz');
    const visible = mcpData(await mcp('/v1/mcp', t.apiKey, 'get_document', { document_id: t.openDoc.documentId }).expect(200));
    expect(visible.content).toContain('wifi');

    const docs = mcpData(await mcp('/v1/mcp', t.apiKey, 'list_documents', {}).expect(200));
    expect((docs.documents as { title: string }[]).map((d) => d.title)).toEqual(['Open doc']);
    const byId = mcpData(await mcp('/v1/mcp', t.apiKey, 'list_documents', { source_id: t.secret.id }).expect(200));
    expect(byId.documents).toEqual([]);

    const sources = mcpData(await mcp('/v1/mcp', t.apiKey, 'list_sources').expect(200));
    expect((sources.sources as { name: string }[]).map((s) => s.name)).toEqual(['open']);
  });

  it('serves no per-source endpoint for a restricted source', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    await mcp(`/v1/mcp/sources/${t.secret.id}`, t.apiKey, 'search', { query: 'zebrafish' }).expect(404);
    await mcp(`/v1/mcp/sources/${t.open.id}`, t.apiKey, 'search', { query: 'zebrafish' }).expect(200);
  });

  it('serves the source again once it is back to project visibility', async () => {
    const t = await setup();
    await restrict(t, []).expect(200);
    await http.put(`/v1/sources/${t.secret.id}/access`).set('Authorization', t.admin).send({ visibility: 'project' }).expect(200);
    const found = mcpData(await mcp('/v1/mcp', t.apiKey, 'search', { query: 'zebrafish', top_k: 10 }).expect(200));
    expect((found.results as unknown[]).length).toBe(2);
  });
});

describe('memory links', () => {
  it('lets an agent link only documents it can see', async () => {
    const t = await setup();
    await restrict(t, [t.aliceId]).expect(200);
    const content = 'Remember the quarterly wifi rotation.';
    const bad = await mcp('/v1/mcp', t.apiKey, 'retain', { content: 'Merger notes.', context: 'planning notes from the deal room', document_ids: [t.secretDoc.documentId] }).expect(200);
    expect(bad.body.result.isError).toBe(true);
    expect(JSON.stringify(bad.body.result)).toContain('Unknown document id');
    const ok = await mcp('/v1/mcp', t.apiKey, 'retain', { content, context: 'planning notes from the deal room', document_ids: [t.openDoc.documentId] }).expect(200);
    expect(ok.body.result.isError).toBe(false);
  });

  it('hides links to restricted documents in the fact list and the memory map', async () => {
    const t = await setup();
    // Link while the source is still open, then restrict it.
    await mcp('/v1/mcp', t.apiKey, 'retain', {
      content: 'Codename lives in the secret doc.',
      context: 'planning notes from the deal room',
      document_ids: [t.secretDoc.documentId, t.openDoc.documentId],
    }).expect(200);
    await restrict(t, [t.aliceId]).expect(200);

    const docsOf = async (auth: string) =>
      (await http.get(`/v1/projects/${t.project.id}/memory`).set('Authorization', auth).expect(200)).body.data[0].documents.map((d: { title: string }) => d.title).sort();
    expect(await docsOf(t.bob)).toEqual(['Open doc']);
    expect(await docsOf(t.alice)).toEqual(['Open doc', 'Secret doc']);

    const mapLabels = async (auth: string) =>
      ((await http.get(`/v1/projects/${t.project.id}/memory/map`).set('Authorization', auth).expect(200)).body as { nodes: { type: string; label: string }[] }).nodes
        .filter((n) => n.type === 'document')
        .map((n) => n.label)
        .sort();
    expect(await mapLabels(t.bob)).toEqual(['Open doc']);
    expect(await mapLabels(t.admin)).toEqual(['Open doc', 'Secret doc']);

    // The agent's own recall does not expose the restricted document either.
    const recalled = JSON.stringify(mcpData(await mcp('/v1/mcp', t.apiKey, 'recall', { query: 'codename' }).expect(200)));
    expect(recalled).not.toContain(t.secretDoc.documentId);
  });
});

describe('migration', () => {
  it('defaults existing and new sources to project visibility, and removes members with the source', async () => {
    const t = await setup();
    const prisma = app.get(PrismaService);
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: t.open.id } })).visibility).toBe('PROJECT');
    await restrict(t, [t.aliceId, t.bobId]).expect(200);
    expect(await prisma.sourceMember.count({ where: { sourceId: t.secret.id } })).toBe(2);
    await prisma.dataSource.delete({ where: { id: t.secret.id } });
    expect(await prisma.sourceMember.count({ where: { sourceId: t.secret.id } })).toBe(0);
  });
});
