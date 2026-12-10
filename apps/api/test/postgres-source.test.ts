import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp());
});
afterAll(async () => {
  await app?.close();
});

const config = {
  host: 'db.example.com',
  database: 'app',
  table: 'articles',
  id_column: 'id',
  text_columns: ['title', 'body'],
};

async function setup() {
  const admin = session(unique('user'), unique('org'), 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
  const create = (body: object) =>
    http.post('/v1/sources').set('Authorization', admin).send({ type: 'postgres', project_id: project.id, name: 'CRM', ...body });
  return { admin, project, create };
}

describe('postgres sources', () => {
  it('creates a source with defaults and never returns the password', async () => {
    const { create } = await setup();
    const res = await create({ config, credential: { username: 'reader', password: 's3cret-pass' }, schedule_minutes: 60 }).expect(201);
    expect(res.body).toMatchObject({
      type: 'postgres',
      has_credential: true,
      config: { host: 'db.example.com', port: 5432, schema: 'public', sslmode: 'require', table: 'articles' },
      pipeline: { schedule_minutes: 60 },
    });
    expect(JSON.stringify(res.body)).not.toContain('s3cret-pass');
  });

  it('accepts an incremental configuration and keeps the watermark settings', async () => {
    const { create } = await setup();
    const res = await create({
      config: { ...config, watermark_column: 'updated_at', full_refresh_hours: 12 },
      credential: { username: 'reader', password: 'pw' },
    }).expect(201);
    expect(res.body.config).toMatchObject({ watermark_column: 'updated_at', full_refresh_hours: 12 });
  });

  it('records the connector version on the source', async () => {
    const { create } = await setup();
    const res = await create({ config, credential: { username: 'reader', password: 'pw' } }).expect(201);
    expect(res.body.connector_version).toBe('1.0.0');
  });

  it('stores the credential encrypted', async () => {
    const { create } = await setup();
    const res = await create({ config, credential: { username: 'reader', password: 'plain-text-pw' } }).expect(201);
    const prisma = app.get(PrismaService);
    const source = await prisma.dataSource.findUniqueOrThrow({ where: { id: res.body.id } });
    const cred = await prisma.connectorCredential.findUniqueOrThrow({ where: { id: source.credentialId! } });
    expect(cred.provider).toBe('postgres');
    expect(cred.encryptedSecret).not.toContain('plain-text-pw');
    expect(cred.encryptedSecret.startsWith('v1.')).toBe(true);
  });

  it.each([
    [{ config: { ...config, table: 'a; drop table x' } }],
    [{ config: { ...config, schema: 'public.evil' } }],
    [{ config: { ...config, text_columns: [] } }],
    [{ config: { ...config, text_columns: ['ok', 'bad col'] } }],
    [{ config: { ...config, sslmode: 'disable' } }],
    [{ config: { ...config, port: 70000 } }],
    [{ config: { ...config, host: '' } }],
    [{ config: { ...config, sync_mode: 'incremental' } }],
    [{ config: { ...config, watermark_column: 'bad col' } }],
    [{ config: { ...config, full_refresh_hours: 0 } }],
    [{ config: undefined }],
    [{ credential: undefined }],
    [{ credential: { username: 'reader' } }],
  ])('rejects invalid input %j', async (patch) => {
    const { create } = await setup();
    const body = { config, credential: { username: 'u', password: 'p' }, ...patch };
    const res = await create(body).expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('can be synced on demand and filtered in search', async () => {
    const { admin, project, create } = await setup();
    const source = (await create({ config, credential: { username: 'u', password: 'p' } }).expect(201)).body;
    const sync = await http.post(`/v1/sources/${source.id}/sync`).set('Authorization', admin).expect(202);
    expect(sync.body.status).toBe('QUEUED');
    await http
      .post('/v1/search')
      .set('Authorization', admin)
      .send({ query: 'x', project_id: project.id, filters: { source_types: ['postgres'] } })
      .expect(200);
  });
});

describe('mysql sources', () => {
  const my = { host: 'db.example.com', database: 'app', table: 'articles', id_column: 'id', text_columns: ['title', 'body'] };

  it('creates a source with the default port, encrypts the password and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'mysql', project_id: project.id, name: 'Shop', config: my, credential: { username: 'reader', password: 'my-secret-pw' } })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'mysql', has_credential: true, config: { port: 3306, table: 'articles' } });
    expect(JSON.stringify(res.body)).not.toContain('my-secret-pw');
  });

  it.each([
    [{ config: { ...my, table: 'a`b' } }],
    [{ config: { ...my, database: 'app.evil' } }],
    [{ config: { ...my, text_columns: [] } }],
    [{ credential: undefined }],
  ])('rejects invalid input %j', async (patch) => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'mysql', project_id: project.id, name: 'Shop', config: my, credential: { username: 'u', password: 'p' }, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('can be filtered in search', async () => {
    const { admin, project } = await setup();
    await http
      .post('/v1/search')
      .set('Authorization', admin)
      .send({ query: 'x', project_id: project.id, filters: { source_types: ['mysql'] } })
      .expect(200);
  });
});

describe('notion sources', () => {
  it('creates a source with an encrypted token and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'notion', project_id: project.id, name: 'Wiki', credential: { token: 'secret_abcdefghijk' } })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'notion', has_credential: true, config: {} });
    expect(JSON.stringify(res.body)).not.toContain('secret_abcdefghijk');
  });

  it.each([[{ credential: undefined }], [{ credential: { token: 'short' } }], [{ config: { max_pages: 0 } }]])(
    'rejects invalid input %j',
    async (patch) => {
      const { admin, project } = await setup();
      const res = await http
        .post('/v1/sources')
        .set('Authorization', admin)
        .send({ type: 'notion', project_id: project.id, name: 'Wiki', credential: { token: 'secret_abcdefghijk' }, ...patch })
        .expect(400);
      expect(res.body.error.code).toBe('validation_error');
    },
  );
});

describe('confluence sources', () => {
  const good = { base_url: 'https://acme.atlassian.net/wiki', space_keys: ['ENG'] };
  const cred = { email: 'bot@example.com', api_token: 'token-abcdefgh' };

  it('creates a source with an encrypted token and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'confluence', project_id: project.id, name: 'Wiki', config: good, credential: cred })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'confluence', has_credential: true, config: good });
    expect(JSON.stringify(res.body)).not.toContain('token-abcdefgh');
  });

  it.each([
    [{ config: {} }],
    [{ config: { base_url: 'not a url' } }],
    [{ config: { ...good, space_keys: [''] } }],
    [{ credential: { email: 'nope', api_token: 'token-abcdefgh' } }],
    [{ credential: { email: 'bot@example.com', api_token: 'short' } }],
    [{ credential: undefined }],
  ])('rejects invalid input %j', async (patch) => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'confluence', project_id: project.id, name: 'Wiki', config: good, credential: cred, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('google drive sources', () => {
  const config = { folder_id: '1AbCdEfGhIjKl' };
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(120)}\n-----END PRIVATE KEY-----\n`;
  const cred = { client_email: 'bot@proj.iam.gserviceaccount.com', private_key: privateKey };

  it('creates a source with an encrypted key and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'google_drive', project_id: project.id, name: 'Drive', config, credential: cred })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'google_drive', has_credential: true, config });
    expect(JSON.stringify(res.body)).not.toContain('AAAAAAAAAA');
  });

  it.each([
    [{ config: {} }],
    [{ config: { folder_id: "x'; drop" } }],
    [{ config: { folder_id: 'ab' } }],
    [{ credential: { client_email: 'nope', private_key: privateKey } }],
    [{ credential: { client_email: 'bot@proj.iam.gserviceaccount.com', private_key: 'x'.repeat(200) } }],
    [{ credential: undefined }],
  ])('rejects invalid input %j', async (patch) => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'google_drive', project_id: project.id, name: 'Drive', config, credential: cred, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('slack sources', () => {
  const cred = { token: 'xoxb-1234567890-abcdef' };

  it('creates a source with an encrypted token and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'slack', project_id: project.id, name: 'Chat', config: { days: 14, channel_ids: ['C0123ABCD'] }, credential: cred })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'slack', has_credential: true, config: { days: 14, channel_ids: ['C0123ABCD'] } });
    expect(JSON.stringify(res.body)).not.toContain('xoxb-1234567890');
  });

  it('defaults to an empty config', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'slack', project_id: project.id, name: 'Chat', credential: cred })
      .expect(201);
    expect(res.body.config).toEqual({});
  });

  it.each([
    [{ config: { days: 0 } }],
    [{ config: { days: 366 } }],
    [{ config: { channel_ids: ['general'] } }],
    [{ credential: { token: 'short' } }],
    [{ credential: undefined }],
  ])('rejects invalid input %j', async (patch) => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'slack', project_id: project.id, name: 'Chat', credential: cred, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('github sources', () => {
  const config = { repos: ['acme/app', 'acme/docs'], include: ['docs'] };
  const cred = { token: 'ghp_abcdefghijklmnop' };

  it('creates a source with an encrypted token and never returns it', async () => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'github', project_id: project.id, name: 'Code', config, credential: cred })
      .expect(201);
    expect(res.body).toMatchObject({ type: 'github', has_credential: true, config });
    expect(JSON.stringify(res.body)).not.toContain('ghp_abcdefghijklmnop');
  });

  it.each([
    [{ config: {} }],
    [{ config: { repos: [] } }],
    [{ config: { repos: ['not-a-repo'] } }],
    [{ config: { repos: ['a/b/c'] } }],
    [{ config: { repos: ['acme/app'], include: ['code'] } }],
    [{ config: { repos: ['acme/app'], api_url: 'nope' } }],
    [{ credential: { token: 'short' } }],
    [{ credential: undefined }],
  ])('rejects invalid input %j', async (patch) => {
    const { admin, project } = await setup();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', admin)
      .send({ type: 'github', project_id: project.id, name: 'Code', config, credential: cred, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});
