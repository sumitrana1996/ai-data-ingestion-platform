import type { INestApplication } from '@nestjs/common';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, startApp, unique } from './helpers.js';

const REDIS_URL = process.env.TEST_REDIS_URL;

/** Runs against a real Redis; CI provides one through TEST_REDIS_URL. */
describe.skipIf(!REDIS_URL)('redis-backed rate limiting', () => {
  const apps: INestApplication[] = [];
  let first: Awaited<ReturnType<typeof startApp>>['http'];
  let second: Awaited<ReturnType<typeof startApp>>['http'];
  let down: Awaited<ReturnType<typeof startApp>>['http'];
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL!);
    for (const [slot, url] of [
      ['first', REDIS_URL!],
      ['second', REDIS_URL!],
      ['down', 'redis://127.0.0.1:1'],
    ] as const) {
      const started = await startApp({ RATE_LIMIT_PER_MINUTE: '3', REDIS_URL: url });
      apps.push(started.app);
      if (slot === 'first') first = started.http;
      else if (slot === 'second') second = started.http;
      else down = started.http;
    }
  });
  afterAll(async () => {
    await Promise.all(apps.map((a) => a.close()));
    await redis.quit();
  });

  it('shares the limit between API instances', async () => {
    const auth = session(unique('user'), unique('org'), 'admin');
    await first.get('/v1/projects').set('Authorization', auth).expect(200);
    await second.get('/v1/projects').set('Authorization', auth).expect(200);
    await first.get('/v1/projects').set('Authorization', auth).expect(200);
    const limited = await second.get('/v1/projects').set('Authorization', auth).expect(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
  });

  it('expires each counter so the window can restart', async () => {
    const auth = session(unique('user'), unique('org'), 'admin');
    await first.get('/v1/projects').set('Authorization', auth).expect(200);
    const keys = await redis.keys('rl:*');
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
    }
  });

  it('keeps serving, with per-instance limits, when Redis is unreachable', async () => {
    const auth = session(unique('user'), unique('org'), 'admin');
    for (let i = 0; i < 3; i++) await down.get('/v1/projects').set('Authorization', auth).expect(200);
    await down.get('/v1/projects').set('Authorization', auth).expect(429);
  });
});
