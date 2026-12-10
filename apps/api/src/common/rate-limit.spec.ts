import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limit.js';

describe('RateLimiter', () => {
  it('allows up to the limit then refuses, with a retry hint', () => {
    let t = 0;
    const l = new RateLimiter(() => t);
    expect([1, 2, 3].map(() => l.hit('a', 3).allowed)).toEqual([true, true, true]);
    t = 20_000;
    const refused = l.hit('a', 3);
    expect(refused).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 40 });
  });
  it('starts a new window after a minute', () => {
    let t = 0;
    const l = new RateLimiter(() => t);
    l.hit('a', 1);
    expect(l.hit('a', 1).allowed).toBe(false);
    t = 60_000;
    expect(l.hit('a', 1).allowed).toBe(true);
  });
  it('counts callers separately and reports what is left', () => {
    const l = new RateLimiter(() => 0);
    expect(l.hit('a', 5).remaining).toBe(4);
    expect(l.hit('b', 5).remaining).toBe(4);
  });
});
