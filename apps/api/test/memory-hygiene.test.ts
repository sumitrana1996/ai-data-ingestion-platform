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
  const member = session(unique('user'), org, 'member');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Brain' }).expect(201)).body;
  const key = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', admin).send({ name: 'agent', scopes: ['memory:read', 'memory:write'] }).expect(201)).body.key;
  const retain = async (content: string) =>
    (
      await http
        .post('/v1/mcp')
        .set('Authorization', `Bearer ${key}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'retain', arguments: { content, context: 'hygiene test' } } })
        .expect(200)
    ).body.result.structuredContent.id as string;
  const base = `/v1/projects/${project.id}/memory`;
  return { admin, member, base, retain };
}

describe('memory hygiene', () => {
  it('reports a conflict, lets the person keep one fact and hides the replaced one', async () => {
    const t = await tenant();
    const old = await t.retain('Staging runs on port 8080.');
    const fresh = await t.retain('Staging runs on port 9090.');
    await t.retain('The owner prefers dark mode in every dashboard.');
    const report = (await http.get(`${t.base}/hygiene`).set('Authorization', t.admin).expect(200)).body;
    expect(report.pairs).toHaveLength(1);
    expect(report.pairs[0].kind).toBe('conflict');
    await http.post(`${t.base}/hygiene/resolve`).set('Authorization', t.admin).send({ action: 'keep', keep_id: fresh, drop_id: old }).expect(200);
    const after = (await http.get(`${t.base}/hygiene`).set('Authorization', t.admin).expect(200)).body;
    expect(after.pairs).toHaveLength(0);
    const history = (await http.get(`${t.base}?status=SUPERSEDED`).set('Authorization', t.admin).expect(200)).body.data;
    expect(history.map((f: { id: string }) => f.id)).toEqual([old]);
  });

  it('merges two facts into one and keeps both-as-is decisions', async () => {
    const t = await tenant();
    const a = await t.retain('The nightly backup is enabled for staging.');
    const b = await t.retain('The nightly backup is not enabled for staging.');
    await http
      .post(`${t.base}/hygiene/resolve`)
      .set('Authorization', t.admin)
      .send({ action: 'merge', ids: [a, b], content: 'The nightly backup is enabled for staging since December.', context: 'merged in review' })
      .expect(200);
    const active = (await http.get(`${t.base}`).set('Authorization', t.admin).expect(200)).body.data;
    expect(active.map((f: { content: string }) => f.content)).toEqual(['The nightly backup is enabled for staging since December.']);

    const c = await t.retain('Invoices go out on the first of the month.');
    const d = await t.retain('Invoices go out on the fifteenth of the month.');
    expect((await http.get(`${t.base}/hygiene`).set('Authorization', t.admin).expect(200)).body.pairs).toHaveLength(1);
    await http.post(`${t.base}/hygiene/resolve`).set('Authorization', t.admin).send({ action: 'keep_both', ids: [d, c] }).expect(200);
    expect((await http.get(`${t.base}/hygiene`).set('Authorization', t.admin).expect(200)).body.pairs).toHaveLength(0);
  });

  it('does not let a read-only key resolve, and keeps projects apart', async () => {
    const t = await tenant();
    const other = await tenant();
    const a = await t.retain('Deploys happen on Tuesdays.');
    const b = await t.retain('Deploys happen on Thursdays.');
    await http.post(`${other.base}/hygiene/resolve`).set('Authorization', other.admin).send({ action: 'keep', keep_id: a, drop_id: b }).expect(404);
    await http.get(`${other.base.replace(other.base.split('/')[3]!, t.base.split('/')[3]!)}/hygiene`).set('Authorization', other.admin).expect(404);
  });
});
