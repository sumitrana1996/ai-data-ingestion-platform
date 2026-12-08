import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.factory.js';
import { type SessionClaims, SessionVerifier } from '../src/auth/session-verifier.js';
import { loadConfig } from '../src/config.js';

export const ENCRYPTION_KEY = randomBytes(32).toString('base64');

/**
 * Stands in for Clerk. A token "user:<id>|org:<id>|role:<role>" is accepted as a
 * verified session for that user, organization and role.
 */
class FakeSessionVerifier extends SessionVerifier {
  async verify(token: string): Promise<SessionClaims | null> {
    const m = /^user:([^|]+)\|org:([^|]+)\|role:([^|]+)$/.exec(token);
    if (!m) return null;
    return { clerkUserId: m[1]!, clerkOrgId: m[2]!, orgSlug: m[2]!.toLowerCase(), orgRole: `org:${m[3]}` };
  }
}

export function session(user: string, org: string, role: 'admin' | 'member' = 'admin'): string {
  return `Bearer user:${user}|org:${org}|role:${role}`;
}

export async function startApp(): Promise<{ app: INestApplication; http: ReturnType<typeof request> }> {
  const dbUrl = new URL(process.env['TEST_DATABASE_ADMIN_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/postgres');
  dbUrl.pathname = `/${process.env['TEST_DATABASE_NAME'] ?? 'ingest_api_test'}`;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: dbUrl.toString(),
    CREDENTIALS_ENCRYPTION_KEY: ENCRYPTION_KEY,
  });
  const app = await createApp(config, (module) => {
    module.providers = (module.providers ?? []).map((p) =>
      typeof p === 'object' && 'provide' in p && p.provide === SessionVerifier
        ? { provide: SessionVerifier, useClass: FakeSessionVerifier }
        : p,
    );
  });
  await app.init();
  return { app, http: request(app.getHttpServer()) };
}

let counter = 0;
/** Unique names so tests never collide, even when run together. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter}`;
}
