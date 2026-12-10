import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { RedisRateLimitStore } from './rate-limit.js';

function fakeRedis(reply: () => Promise<unknown>) {
  return { eval: vi.fn(reply), quit: vi.fn(() => Promise.resolve('OK')), disconnect: vi.fn() };
}

describe('RedisRateLimitStore', () => {
  it('turns the script reply into an allow/refuse decision with a retry hint', async () => {
    const redis = fakeRedis(() => Promise.resolve([4, 12_300]));
    const store = new RedisRateLimitStore(redis as never);
    expect(await store.hit('a', 5)).toEqual({ allowed: true, remaining: 1, retryAfterSeconds: 13 });
    redis.eval.mockResolvedValueOnce([6, 800]);
    expect(await store.hit('a', 5)).toEqual({ allowed: false, remaining: 0, retryAfterSeconds: 1 });
  });

  it('prefixes keys and sends the window length', async () => {
    const redis = fakeRedis(() => Promise.resolve([1, 60_000]));
    await new RedisRateLimitStore(redis as never, 'x:').hit('user:route', 3);
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'x:user:route', '60000');
  });

  it('falls back to in-memory counting when Redis fails, and warns only once in a while', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const redis = fakeRedis(() => Promise.reject(new Error('ECONNREFUSED')));
    const store = new RedisRateLimitStore(redis as never);
    expect((await store.hit('a', 2)).allowed).toBe(true);
    expect((await store.hit('a', 2)).allowed).toBe(true);
    expect((await store.hit('a', 2)).allowed).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('closes the connection, and force-disconnects if a graceful close fails', async () => {
    const ok = fakeRedis(() => Promise.resolve([1, 1]));
    await new RedisRateLimitStore(ok as never).close();
    expect(ok.quit).toHaveBeenCalled();
    const bad = fakeRedis(() => Promise.resolve([1, 1]));
    bad.quit.mockRejectedValueOnce(new Error('closed'));
    await new RedisRateLimitStore(bad as never).close();
    expect(bad.disconnect).toHaveBeenCalled();
  });
});
