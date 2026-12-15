import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CredentialsCipher } from '../src/crypto/credentials-cipher.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp({
    OAUTH_REDIRECT_BASE_URL: 'https://app.example.com/',
    GOOGLE_OAUTH_CLIENT_ID: 'gid',
    GOOGLE_OAUTH_CLIENT_SECRET: 'gsecret',
    NOTION_OAUTH_CLIENT_ID: 'nid',
    NOTION_OAUTH_CLIENT_SECRET: 'nsecret',
    SLACK_OAUTH_CLIENT_ID: 'sid',
    SLACK_OAUTH_CLIENT_SECRET: 'ssecret',
  }));
});
afterAll(async () => {
  await app?.close();
});
afterEach(() => vi.restoreAllMocks());

/** Stands in for the provider's token endpoint; the test server itself is reached through supertest, not fetch. */
function providerReplies(reply: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(reply), { status: 200 }));
}

function idToken(email: string) {
  return `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`;
}

async function startFlow(auth: string, type: string) {
  const res = await http.post(`/v1/oauth/${type}/start`).set('Authorization', auth).expect(201);
  const url = new URL(res.body.authorize_url);
  return { url, state: url.searchParams.get('state')! };
}

describe('oauth connect', () => {
  it('lists only the providers that are configured', async () => {
    const admin = session(unique('user'), unique('org'));
    const res = await http.get('/v1/oauth/providers').set('Authorization', admin).expect(200);
    expect(res.body.data.map((p: { source_type: string }) => p.source_type)).toEqual(['google_drive', 'notion', 'slack']);
  });

  it('builds the consent address with state, scopes, PKCE and the dashboard redirect', async () => {
    const admin = session(unique('user'), unique('org'));
    const { url } = await startFlow(admin, 'google_drive');
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('gid');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/oauth/callback');
    expect(url.searchParams.get('scope')).toContain('drive.readonly');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('client_secret')).toBeNull();
  });

  it('refuses providers that are not configured and keys that cannot connect', async () => {
    const admin = session(unique('user'), unique('org'));
    await http.post('/v1/oauth/github/start').set('Authorization', admin).expect(400);
    await http.post('/v1/oauth/s3/start').set('Authorization', admin).expect(400);
    await http.post('/v1/oauth/notion/start').set('Authorization', 'Bearer nope').expect(401);
    const member = session(unique('user'), unique('org'), 'member');
    await http.post('/v1/oauth/notion/start').set('Authorization', member).expect(403);
  });

  it('stores tokens encrypted, then creates a source from the connection', async () => {
    const admin = session(unique('user'), unique('org'));
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
    const { state } = await startFlow(admin, 'google_drive');
    const fetchMock = providerReplies({ access_token: 'ya29.access', refresh_token: 'refresh-1', expires_in: 3600, id_token: idToken('ana@acme.com') });
    const done = await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'the-code', state }).expect(201);
    expect(done.body).toMatchObject({ source_type: 'google_drive', account: 'ana@acme.com' });
    expect(JSON.stringify(done.body)).not.toContain('ya29');
    const sent = new URLSearchParams(fetchMock.mock.calls[0]![1]!.body as string);
    expect(sent.get('code')).toBe('the-code');
    expect(sent.get('code_verifier')).toBeTruthy();
    expect(sent.get('client_secret')).toBe('gsecret');

    const prisma = app.get(PrismaService);
    const row = await prisma.connectorCredential.findUniqueOrThrow({ where: { id: done.body.credential_id } });
    expect(row.encryptedSecret).not.toContain('ya29');
    const secret = JSON.parse(app.get(CredentialsCipher).decrypt(row.encryptedSecret));
    expect(secret).toMatchObject({ oauth: true, token: 'ya29.access', refresh_token: 'refresh-1', account: 'ana@acme.com' });
    expect(secret.expires_at).toBeGreaterThan(Date.now() / 1000 + 3000);

    const created = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'google_drive', project_id: project.id, name: 'Handbook', config: { folder_id: 'folder12345' }, oauth_credential_id: done.body.credential_id })
      .expect(201);
    expect(created.body).toMatchObject({ has_credential: true, connection: { type: 'oauth', account: 'ana@acme.com' } });
    expect(JSON.stringify(created.body)).not.toContain('refresh-1');

    // A connection can be used by one source only.
    await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'google_drive', project_id: project.id, name: 'Again', config: { folder_id: 'folder12345' }, oauth_credential_id: done.body.credential_id })
      .expect(400);
  });

  it('rejects a connection for the wrong source type, another organization or a missing credential', async () => {
    const admin = session(unique('user'), unique('org'));
    const other = session(unique('user'), unique('org'));
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
    const { state } = await startFlow(admin, 'notion');
    providerReplies({ access_token: 'secret_abc', workspace_name: 'Acme HQ' });
    const done = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;
    expect(done.account).toBe('Acme HQ');
    const make = (auth: string, extra: object) =>
      http.post('/v1/sources').set('Authorization', auth).send({ type: 'notion', name: 'N', ...extra });
    const otherProject = (await http.post('/v1/projects').set('Authorization', other).send({ name: 'P' }).expect(201)).body;
    await make(other, { project_id: otherProject.id, oauth_credential_id: done.credential_id }).expect(400);
    await make(admin, { project_id: project.id, type: 'slack', oauth_credential_id: done.credential_id }).expect(400);
    await make(admin, { project_id: project.id }).expect(400);
    await make(admin, { project_id: project.id, credential: { token: 'secret_manual_token' }, oauth_credential_id: done.credential_id }).expect(400);
    await make(admin, { project_id: project.id, oauth_credential_id: done.credential_id }).expect(201);
  });

  it('lists what a fresh connection can reach, one Drive level at a time, and refuses anyone else', async () => {
    const admin = session(unique('user'), unique('org'));
    const other = session(unique('user'), unique('org'));
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
    const { state } = await startFlow(admin, 'google_drive');
    providerReplies({ access_token: 'ya29.access', refresh_token: 'r', expires_in: 3600, id_token: idToken('ana@acme.com') });
    const done = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;

    const listed = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ files: [{ id: 'f1', name: 'Handbook' }] }), { status: 200 }));
    listed.mockClear();
    const res = await http.get(`/v1/oauth/credentials/${done.credential_id}/resources?parent=abc_DEF`).set('Authorization', admin).expect(200);
    expect(res.body.data).toEqual([{ id: 'f1', name: 'Handbook' }]);
    const url = new URL(String(listed.mock.calls[0]![0]));
    expect(url.searchParams.get('q')).toContain("'abc_DEF' in parents");
    expect((listed.mock.calls[0]![1]!.headers as Record<string, string>)['Authorization']).toBe('Bearer ya29.access');

    // A parent that is not an id cannot inject into the Drive query.
    await http.get(`/v1/oauth/credentials/${done.credential_id}/resources?parent=${encodeURIComponent("x' or '1'='1")}`).set('Authorization', admin).expect(200);
    expect(new URL(String(listed.mock.calls[1]![0])).searchParams.get('q')).toContain("'root' in parents");

    await http.get(`/v1/oauth/credentials/${done.credential_id}/resources`).set('Authorization', other).expect(404);
    await http.get(`/v1/oauth/credentials/${done.credential_id}/resources`).set('Authorization', 'Bearer nope').expect(401);

    // Once a source uses the connection it can no longer be browsed.
    await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'google_drive', project_id: project.id, name: 'Handbook', config: { folder_id: 'folder12345' }, oauth_credential_id: done.credential_id })
      .expect(201);
    await http.get(`/v1/oauth/credentials/${done.credential_id}/resources`).set('Authorization', admin).expect(404);
  });

  it('lists Slack channels and has nothing to list for Notion', async () => {
    const admin = session(unique('user'), unique('org'));
    let { state } = await startFlow(admin, 'slack');
    providerReplies({ ok: true, access_token: 'xoxb-1', team: { name: 'Acme' } });
    const slack = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, channels: [{ id: 'C1', name: 'general' }] }), { status: 200 }));
    const res = await http.get(`/v1/oauth/credentials/${slack.credential_id}/resources`).set('Authorization', admin).expect(200);
    expect(res.body.data).toEqual([{ id: 'C1', name: '#general' }]);
    // Other tests count unused Slack connections, so do not leave this one behind.
    await app.get(PrismaService).connectorCredential.delete({ where: { id: slack.credential_id } });

    ({ state } = await startFlow(admin, 'notion'));
    providerReplies({ access_token: 'secret_abc', workspace_name: 'Acme HQ' });
    const notion = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;
    const none = await http.get(`/v1/oauth/credentials/${notion.credential_id}/resources`).set('Authorization', admin).expect(200);
    expect(none.body.data).toEqual([]);
  });

  it('only the user who started the flow can finish it, and states expire or cannot be forged', async () => {
    const orgId = unique('org');
    const ana = session(unique('ana'), orgId);
    const bob = session(unique('bob'), orgId);
    const { state } = await startFlow(ana, 'slack');
    const fetchMock = providerReplies({ ok: true, access_token: 'xoxb-1', team: { name: 'Acme' } });
    await http.post('/v1/oauth/complete').set('Authorization', bob).send({ code: 'c', state }).expect(400);
    await http.post('/v1/oauth/complete').set('Authorization', ana).send({ code: 'c', state: `${state}x` }).expect(400);
    await http.post('/v1/oauth/complete').set('Authorization', ana).send({ code: 'c', state: 'garbage' }).expect(400);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    await http.post('/v1/oauth/complete').set('Authorization', ana).send({ code: 'c', state }).expect(400);
    vi.useRealTimers();
  });

  it('reports a provider that refuses the code without leaking details', async () => {
    const admin = session(unique('user'), unique('org'));
    const { state } = await startFlow(admin, 'slack');
    providerReplies({ ok: false, error: 'invalid_code' });
    const res = await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'bad', state }).expect(400);
    expect(JSON.stringify(res.body)).not.toContain('invalid_code');
  });

  it('reconnecting swaps the credential and resumes a paused source', async () => {
    const admin = session(unique('user'), unique('org'));
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
    const connect = async (token: string) => {
      const { state } = await startFlow(admin, 'notion');
      providerReplies({ access_token: token, workspace_name: 'Acme HQ' });
      return (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body.credential_id as string;
    };
    const first = await connect('secret_first_token');
    const source = (
      await http.post('/v1/sources').set('Authorization', admin).send({ type: 'notion', project_id: project.id, name: 'N', oauth_credential_id: first }).expect(201)
    ).body;
    const prisma = app.get(PrismaService);
    await prisma.dataSource.update({ where: { id: source.id }, data: { status: 'PAUSED', statusReason: 'The provider refused access' } });
    const second = await connect('secret_second_token');
    const res = await http.patch(`/v1/sources/${source.id}`).set('Authorization', admin).send({ oauth_credential_id: second }).expect(200);
    expect(res.body).toMatchObject({ status: 'ACTIVE', status_reason: null, connection: { type: 'oauth', account: 'Acme HQ' } });
    expect(await prisma.connectorCredential.findUnique({ where: { id: first } })).toBeNull();
  });

  it('manual keys still work and show as manual', async () => {
    const admin = session(unique('user'), unique('org'));
    const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'notion', project_id: project.id, name: 'N', credential: { token: 'secret_manual_token' } })
      .expect(201);
    expect(res.body.connection).toEqual({ type: 'manual', account: null });
  });

  describe('disconnect', () => {
    async function connected(admin: string, type: 'notion' | 'slack', projectId: string) {
      const { state } = await startFlow(admin, type);
      providerReplies(type === 'slack' ? { ok: true, access_token: 'xoxb-secret', team: { name: 'Acme' } } : { access_token: 'secret_tok', workspace_name: 'Acme HQ' });
      const done = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;
      return (
        await http.post('/v1/sources').set('Authorization', admin).send({ type, project_id: projectId, name: 'S', oauth_credential_id: done.credential_id }).expect(201)
      ).body as { id: string };
    }

    it('keeps the source and its documents: deletes the credential, revokes with the provider and pauses', async () => {
      const admin = session(unique('user'), unique('org'));
      const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
      const source = await connected(admin, 'slack', project.id);
      const prisma = app.get(PrismaService);
      const before = await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } });
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockClear().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const res = await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', admin).send({}).expect(201);
      expect(res.body).toMatchObject({ deleted: false, revoked: true, source: { status: 'PAUSED', status_reason: 'Disconnected by a user', has_credential: false, connection: null } });
      expect(fetchMock.mock.calls[0]![0]).toBe('https://slack.com/api/auth.revoke');
      expect((fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)['Authorization']).toBe('Bearer xoxb-secret');
      expect(await prisma.connectorCredential.findUnique({ where: { id: before.credentialId! } })).toBeNull();
      expect(await prisma.dataSource.findUnique({ where: { id: source.id } })).not.toBeNull();
      expect(await prisma.auditLog.count({ where: { action: 'source.disconnect', target: `source:${source.id}` } })).toBe(1);
      // A new account can be connected to the same source afterwards.
      const { state } = await startFlow(admin, 'slack');
      providerReplies({ ok: true, access_token: 'xoxb-new', team: { name: 'Acme' } });
      const done = (await http.post('/v1/oauth/complete').set('Authorization', admin).send({ code: 'c', state }).expect(201)).body;
      const back = await http.patch(`/v1/sources/${source.id}`).set('Authorization', admin).send({ oauth_credential_id: done.credential_id }).expect(200);
      expect(back.body).toMatchObject({ status: 'ACTIVE', connection: { type: 'oauth' } });
    });

    it('deletes the source with its documents when asked, and still disconnects if the provider is unreachable', async () => {
      const admin = session(unique('user'), unique('org'));
      const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
      const source = await connected(admin, 'slack', project.id);
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
      const res = await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', admin).send({ delete_data: true }).expect(201);
      expect(res.body).toEqual({ deleted: true, revoked: false, source: null });
      await http.get(`/v1/sources/${source.id}`).set('Authorization', admin).expect(404);
      expect(await app.get(PrismaService).connectorCredential.count({ where: { sources: { none: {} }, provider: 'slack', createdAt: { gt: new Date(Date.now() - 60_000) } } })).toBe(0);
    });

    it('does not call a provider without a revoke API, and respects roles and organizations', async () => {
      const org = unique('org');
      const admin = session(unique('user'), org);
      const other = session(unique('user'), unique('org'));
      const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
      const source = await connected(admin, 'notion', project.id);
      await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', session(unique('user'), org, 'member')).send({}).expect(403);
      await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', other).send({}).expect(404);
      await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', 'Bearer nope').send({}).expect(401);
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockClear();
      await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', admin).send({ delete_data: 'yes' }).expect(400);
      const res = await http.post(`/v1/sources/${source.id}/disconnect`).set('Authorization', admin).send({}).expect(201);
      expect(res.body.revoked).toBe(false);
      expect(res.body.source.status).toBe('PAUSED');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
