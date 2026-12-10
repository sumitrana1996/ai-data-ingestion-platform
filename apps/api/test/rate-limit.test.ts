import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, startApp, unique } from './helpers.js';

let app: INestApplication;
let http: Awaited<ReturnType<typeof startApp>>['http'];

beforeAll(async () => {
  ({ app, http } = await startApp({ RATE_LIMIT_PER_MINUTE: '3' }));
});
afterAll(async () => {
  await app?.close();
});

describe('rate limiting', () => {
  it('returns 429 with Retry-After after the limit and keeps callers separate', async () => {
    const org = unique('org');
    const a = session(unique('user'), org, 'admin');
    const b = session(unique('user'), org, 'admin');
    for (let i = 0; i < 3; i++) {
      const ok = await http.get('/v1/projects').set('Authorization', a).expect(200);
      expect(ok.headers['x-ratelimit-limit']).toBe('3');
    }
    const limited = await http.get('/v1/projects').set('Authorization', a).expect(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await http.get('/v1/projects').set('Authorization', b).expect(200);
  });

  it('does not limit the health check', async () => {
    for (let i = 0; i < 6; i++) await http.get('/health').expect(200);
  });
});
