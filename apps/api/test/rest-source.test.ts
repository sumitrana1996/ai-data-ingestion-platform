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

const config = { url: 'https://api.example.com/v1/articles', items_path: 'data.items', id_field: 'id', text_fields: ['title', 'body'] };

async function setup() {
  const admin = session(unique('user'), unique('org'), 'admin');
  const project = (await http.post('/v1/projects').set('Authorization', admin).send({ name: 'P' }).expect(201)).body;
  const create = (body: object) =>
    http.post('/v1/sources').set('Authorization', admin).send({ type: 'rest', project_id: project.id, name: 'Help center', ...body });
  return { admin, project, create };
}

describe('rest sources', () => {
  it('creates a public API source with defaults and no credential', async () => {
    const { create } = await setup();
    const res = await create({ config }).expect(201);
    expect(res.body).toMatchObject({ type: 'rest', has_credential: false, config: { pagination: { type: 'none' }, items_path: 'data.items' } });
  });

  it('stores a bearer token encrypted and never returns it', async () => {
    const { create } = await setup();
    const res = await create({
      config: { ...config, pagination: { type: 'cursor', next_cursor_path: 'meta.next' } },
      credential: { type: 'bearer', token: 'tok-super-secret' },
      schedule_minutes: 60,
    }).expect(201);
    expect(res.body).toMatchObject({ has_credential: true, pipeline: { schedule_minutes: 60 } });
    expect(JSON.stringify(res.body)).not.toContain('tok-super-secret');
    const prisma = app.get(PrismaService);
    const source = await prisma.dataSource.findUniqueOrThrow({ where: { id: res.body.id } });
    const cred = await prisma.connectorCredential.findUniqueOrThrow({ where: { id: source.credentialId! } });
    expect(cred.provider).toBe('rest');
    expect(cred.encryptedSecret).not.toContain('tok-super-secret');
  });

  it.each([
    [{ config: { ...config, url: 'http://api.example.com/a' } }],
    [{ config: { ...config, url: 'not a url' } }],
    [{ config: { ...config, id_field: 'bad field!' } }],
    [{ config: { ...config, text_fields: [] } }],
    [{ config: { ...config, pagination: { type: 'cursor' } } }],
    [{ config: { ...config, pagination: { type: 'page', page_param: 'bad param' } } }],
    [{ config: { ...config, pagination: { type: 'spiral' } } }],
    [{ config: undefined }],
    [{ credential: { type: 'header', name: 'Host', value: 'evil' } }],
    [{ credential: { type: 'header', name: 'bad name', value: 'x' } }],
    [{ credential: { type: 'bearer' } }],
    [{ credential: { type: 'oauth', token: 'x' } }],
  ])('rejects invalid input %j', async (patch) => {
    const { create } = await setup();
    const res = await create({ config, ...patch }).expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('accepts all three credential types and can be filtered in search', async () => {
    const { admin, project, create } = await setup();
    for (const credential of [
      { type: 'header', name: 'X-Api-Key', value: 'k' },
      { type: 'basic', username: 'u', password: 'p' },
    ]) {
      await create({ config, credential }).expect(201);
    }
    await http
      .post('/v1/search')
      .set('Authorization', admin)
      .send({ query: 'x', project_id: project.id, filters: { source_types: ['rest'] } })
      .expect(200);
  });
});
