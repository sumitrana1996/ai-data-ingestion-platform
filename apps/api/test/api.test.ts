import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { CredentialsCipher } from '../src/crypto/credentials-cipher.js';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp());
});
afterAll(async () => {
  await app?.close();
});

/** Creates an organization (via its first admin), a project and an S3 source. */
async function tenant() {
  const org = unique('org');
  const admin = session(unique('user'), org, 'admin');
  const project = await http.post('/v1/projects').set('Authorization', admin).send({ name: 'Docs' }).expect(201);
  const source = await http
    .post('/v1/sources')
    .set('Authorization', admin)
    .send({
      type: 's3',
      project_id: project.body.id,
      name: 'Policies bucket',
      config: { bucket: 'acme-policies', prefix: 'hr/', region: 'us-east-1' },
      credential: { access_key_id: 'AKIAEXAMPLE', secret_access_key: 'super-secret-value' },
    })
    .expect(201);
  const key = await http
    .post(`/v1/projects/${project.body.id}/api-keys`)
    .set('Authorization', admin)
    .send({ name: 'backend' })
    .expect(201);
  return { org, admin, project: project.body, source: source.body, apiKey: `Bearer ${key.body.key}`, keyBody: key.body };
}

describe('health', () => {
  it('reports ok without authentication', async () => {
    await http.get('/health').expect(200, { status: 'ok' });
  });
});

describe('authentication', () => {
  it('rejects requests without credentials using the standard error shape', async () => {
    const res = await http.get('/v1/projects').expect(401);
    expect(res.body.error).toMatchObject({ code: 'unauthorized' });
    expect(res.body.error.request_id).toMatch(/^req_/);
    expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
  });

  it('rejects unknown API keys and garbage tokens', async () => {
    await http.get('/v1/projects').set('Authorization', 'Bearer sk_not_a_real_key').expect(401);
    await http.get('/v1/projects').set('Authorization', 'Bearer nonsense').expect(401);
  });

  it('rejects a revoked API key', async () => {
    const t = await tenant();
    await http.get('/v1/projects').set('Authorization', t.apiKey).expect(200);
    await http.delete(`/v1/projects/${t.project.id}/api-keys/${t.keyBody.id}`).set('Authorization', t.admin).expect(200);
    await http.get('/v1/projects').set('Authorization', t.apiKey).expect(401);
  });
});

describe('roles and scopes', () => {
  it('lets members read but not create projects', async () => {
    const t = await tenant();
    const member = session(unique('user'), t.org, 'member');
    await http.get('/v1/projects').set('Authorization', member).expect(200);
    const res = await http.post('/v1/projects').set('Authorization', member).send({ name: 'Nope' }).expect(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('never lets an API key mint another key', async () => {
    const t = await tenant();
    await http.post(`/v1/projects/${t.project.id}/api-keys`).set('Authorization', t.apiKey).send({ name: 'x' }).expect(403);
  });

  it('enforces API key scopes', async () => {
    const t = await tenant();
    // Default key scopes do not include sources:write.
    await http
      .post('/v1/sources')
      .set('Authorization', t.apiKey)
      .send({ type: 'upload', name: 'Uploads' })
      .expect(403);
    await http.get('/v1/sources').set('Authorization', t.apiKey).expect(200);
  });
});

describe('sources and credentials', () => {
  it('stores credentials encrypted and never returns them', async () => {
    const t = await tenant();
    expect(JSON.stringify(t.source)).not.toContain('super-secret-value');
    expect(t.source).toMatchObject({ type: 's3', has_credential: true, status: 'ACTIVE' });

    const prisma = app.get(PrismaService);
    const row = await prisma.dataSource.findUniqueOrThrow({ where: { id: t.source.id }, include: { credential: true } });
    expect(row.credential!.encryptedSecret).not.toContain('super-secret-value');
    const decrypted = JSON.parse(app.get(CredentialsCipher).decrypt(row.credential!.encryptedSecret));
    expect(decrypted.secret_access_key).toBe('super-secret-value');

    const audit = await prisma.auditLog.findMany({ where: { organizationId: row.organizationId } });
    expect(JSON.stringify(audit)).not.toContain('super-secret-value');
  });

  it('validates input with field-level details', async () => {
    const t = await tenant();
    const res = await http
      .post('/v1/sources')
      .set('Authorization', t.admin)
      .send({ type: 's3', project_id: t.project.id, name: 'x', config: { region: 'us-east-1' } })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'config.bucket' })]));
  });
});

describe('sync jobs', () => {
  it('queues one job and rejects a second while it is active', async () => {
    const t = await tenant();
    const first = await http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.apiKey).expect(202);
    expect(first.body).toMatchObject({ status: 'QUEUED', trigger: 'MANUAL', attempts: 0 });

    const second = await http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.apiKey).expect(409);
    expect(second.body.error).toMatchObject({ code: 'job_already_active', details: { job_id: first.body.id } });
  });

  it('returns the original job for a repeated Idempotency-Key', async () => {
    const t = await tenant();
    const a = await http
      .post(`/v1/sources/${t.source.id}/sync`)
      .set('Authorization', t.apiKey)
      .set('Idempotency-Key', 'sync-req-0001')
      .expect(202);
    const b = await http
      .post(`/v1/sources/${t.source.id}/sync`)
      .set('Authorization', t.apiKey)
      .set('Idempotency-Key', 'sync-req-0001')
      .expect(200);
    expect(b.body.id).toBe(a.body.id);
  });

  it('allows only one of many concurrent sync requests to create a job', async () => {
    const t = await tenant();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.apiKey)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 202)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(7);
  });

  it('cancels a queued job, then allows a retry', async () => {
    const t = await tenant();
    const job = await http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.admin).expect(202);
    const cancelled = await http.post(`/v1/jobs/${job.body.id}/cancel`).set('Authorization', t.admin).expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    const retry = await http.post(`/v1/jobs/${job.body.id}/retry`).set('Authorization', t.admin).expect(202);
    expect(retry.body).toMatchObject({ status: 'QUEUED', trigger: 'RETRY' });
    expect(retry.body.id).not.toBe(job.body.id);
  });

  it('pages through jobs newest first', async () => {
    const t = await tenant();
    for (let i = 0; i < 3; i++) {
      const job = await http.post(`/v1/sources/${t.source.id}/sync`).set('Authorization', t.admin).expect(202);
      await http.post(`/v1/jobs/${job.body.id}/cancel`).set('Authorization', t.admin).expect(200);
    }
    const page1 = await http.get('/v1/jobs?limit=2').set('Authorization', t.apiKey).expect(200);
    expect(page1.body.data).toHaveLength(2);
    const page2 = await http.get(`/v1/jobs?limit=2&cursor=${page1.body.next_cursor}`).set('Authorization', t.apiKey).expect(200);
    expect(page2.body.data).toHaveLength(1);
    expect(page2.body.next_cursor).toBeNull();
  });
});

describe('tenant isolation', () => {
  it('hides every resource of one organization from another', async () => {
    const a = await tenant();
    const b = await tenant();
    const jobA = await http.post(`/v1/sources/${a.source.id}/sync`).set('Authorization', a.apiKey).expect(202);

    for (const auth of [b.admin, b.apiKey]) {
      await http.get(`/v1/projects/${a.project.id}`).set('Authorization', auth).expect(404);
      await http.get(`/v1/sources/${a.source.id}`).set('Authorization', auth).expect(404);
      await http.post(`/v1/sources/${a.source.id}/sync`).set('Authorization', auth).expect(404);
      await http.get(`/v1/jobs/${jobA.body.id}`).set('Authorization', auth).expect(404);
      // The default API key lacks jobs:write, so it is stopped (403) before any lookup.
      const writeDenied = auth === b.apiKey ? 403 : 404;
      await http.post(`/v1/jobs/${jobA.body.id}/cancel`).set('Authorization', auth).expect(writeDenied);
      await http.post(`/v1/jobs/${jobA.body.id}/retry`).set('Authorization', auth).expect(writeDenied);

      const projects = await http.get('/v1/projects').set('Authorization', auth).expect(200);
      expect(projects.body.data.map((p: { id: string }) => p.id)).not.toContain(a.project.id);
      const sources = await http.get('/v1/sources').set('Authorization', auth).expect(200);
      expect(sources.body.data.map((s: { id: string }) => s.id)).not.toContain(a.source.id);
      const jobs = await http.get('/v1/jobs').set('Authorization', auth).expect(200);
      expect(jobs.body.data.map((j: { id: string }) => j.id)).not.toContain(jobA.body.id);
    }

    // Org B cannot create resources inside org A's project, or manage its keys.
    await http
      .post('/v1/sources')
      .set('Authorization', b.admin)
      .send({ type: 'upload', project_id: a.project.id, name: 'Sneaky' })
      .expect(404);
    await http.get(`/v1/projects/${a.project.id}/api-keys`).set('Authorization', b.admin).expect(404);
    await http.delete(`/v1/projects/${a.project.id}/api-keys/${a.keyBody.id}`).set('Authorization', b.admin).expect(404);
  });

  it('keeps an API key inside its own project within the same organization', async () => {
    const t = await tenant();
    const other = await http.post('/v1/projects').set('Authorization', t.admin).send({ name: 'Other' }).expect(201);
    await http.get(`/v1/projects/${other.body.id}`).set('Authorization', t.apiKey).expect(404);
    const list = await http.get('/v1/projects').set('Authorization', t.apiKey).expect(200);
    expect(list.body.data.map((p: { id: string }) => p.id)).toEqual([t.project.id]);
  });

  it('does not let Idempotency-Keys collide across organizations', async () => {
    const a = await tenant();
    const b = await tenant();
    const ja = await http.post(`/v1/sources/${a.source.id}/sync`).set('Authorization', a.apiKey).set('Idempotency-Key', 'shared-key-123').expect(202);
    const jb = await http.post(`/v1/sources/${b.source.id}/sync`).set('Authorization', b.apiKey).set('Idempotency-Key', 'shared-key-123').expect(202);
    expect(jb.body.id).not.toBe(ja.body.id);
  });
});
