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

describe('who am I', () => {
  it('tells an admin and a member apart by role and scopes', async () => {
    const org = unique('org');
    const admin = (await http.get('/v1/me').set('Authorization', session(unique('a'), org, 'admin')).expect(200)).body;
    expect(admin.role).toBe('admin');
    expect(admin.scopes).toContain('sources:write');
    expect(admin.organization.id).toBeTruthy();
    const member = (await http.get('/v1/me').set('Authorization', session(unique('m'), org, 'member')).expect(200)).body;
    expect(member.role).toBe('member');
    expect(member.scopes).toContain('sources:read');
    expect(member.scopes).not.toContain('sources:write');
    expect(member.scopes).not.toContain('members:read');
  });

  it('refuses API keys and anonymous callers', async () => {
    const auth = session(unique('a'), unique('org'), 'admin');
    const project = (await http.post('/v1/projects').set('Authorization', auth).send({ name: 'P' }).expect(201)).body;
    const key = (await http.post(`/v1/projects/${project.id}/api-keys`).set('Authorization', auth).send({ name: 'k' }).expect(201)).body.key as string;
    await http.get('/v1/me').set('Authorization', `Bearer ${key}`).expect(403);
    await http.get('/v1/me').expect(401);
  });
});

describe('members', () => {
  it('lists only the caller\'s organization, for admins only', async () => {
    const org = unique('org');
    const admin = session(unique('a'), org, 'admin');
    const member = session(unique('m'), org, 'member');
    await http.get('/v1/me').set('Authorization', member).expect(200); // signs the member in, mirroring them
    await http.get('/v1/me').set('Authorization', session(unique('x'), unique('other'), 'admin')).expect(200);
    const res = await http.get('/v1/members').set('Authorization', admin).expect(200);
    expect(res.body.data.map((m: { role: string }) => m.role).sort()).toEqual(['admin', 'member']);
    await http.get('/v1/members').set('Authorization', member).expect(403);
  });
});

describe('audit log', () => {
  it('lists newest first with paging, filters by action, and is admin-only and tenant-scoped', async () => {
    const org = unique('org');
    const admin = session(unique('a'), org, 'admin');
    for (const name of ['One', 'Two', 'Three']) await http.post('/v1/projects').set('Authorization', admin).send({ name }).expect(201);
    const other = session(unique('b'), unique('org'), 'admin');
    await http.post('/v1/projects').set('Authorization', other).send({ name: 'Elsewhere' }).expect(201);

    const first = (await http.get('/v1/audit-logs?limit=2').set('Authorization', admin).expect(200)).body;
    expect(first.data).toHaveLength(2);
    expect(first.data[0].action).toBe('project.create');
    expect(first.next_before).toBeTruthy();
    const second = (await http.get('/v1/audit-logs').query({ limit: 2, before: first.next_before }).set('Authorization', admin).expect(200)).body;
    expect(second.data).toHaveLength(1);
    expect(second.next_before).toBeNull();
    const ids = [...first.data, ...second.data].map((r: { id: string }) => r.id);
    expect(new Set(ids).size).toBe(3);

    const filtered = (await http.get('/v1/audit-logs?action=source.delete').set('Authorization', admin).expect(200)).body;
    expect(filtered.data).toEqual([]);
    await http.get('/v1/audit-logs?limit=0').set('Authorization', admin).expect(400);
    await http.get('/v1/audit-logs').set('Authorization', session(unique('m'), org, 'member')).expect(403);
  });
});
