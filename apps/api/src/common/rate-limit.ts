import { CanActivate, ExecutionContext, Inject, Injectable, Logger, OnModuleDestroy, SetMetadata } from '@nestjs/common';
import { Redis } from 'ioredis';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { actorOf, type Principal } from '../auth/principal.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { ApiError } from './errors.js';

export const RATE_LIMIT = 'rate:limit';

/** Overrides the per-minute limit for one route, for example a stricter limit on uploads. */
export const RateLimit = (perMinute: number) => SetMetadata(RATE_LIMIT, perMinute);

const WINDOW_MS = 60_000;

export interface HitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/** Where the counters live. */
export interface RateLimitStore {
  hit(key: string, limit: number): Promise<HitResult>;
  close(): Promise<void>;
}

/**
 * Fixed-window limiter keyed by caller and route, with counters in this process's memory. With N API
 * instances the effective limit is up to N times higher; set REDIS_URL to share the counters instead.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  hit(key: string, limit: number): HitResult {
    const now = this.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= WINDOW_MS) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
      if (this.windows.size > 50_000) this.sweep(now);
    }
    w.count += 1;
    return {
      allowed: w.count <= limit,
      remaining: Math.max(0, limit - w.count),
      retryAfterSeconds: Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000)),
    };
  }

  private sweep(now: number): void {
    for (const [k, w] of this.windows) if (now - w.start >= WINDOW_MS) this.windows.delete(k);
  }
}

const COUNT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {c, ttl}
`;

/**
 * Counters shared by every API instance, in Redis. One atomic script per request increments the counter and
 * starts the window on the first hit. If Redis is slow or down the request is counted in memory instead, so
 * an outage degrades to per-instance limits rather than blocking or unprotecting the API.
 */
export class RedisRateLimitStore implements RateLimitStore {
  private readonly logger = new Logger('RateLimit');
  private readonly fallback = new RateLimiter();
  private lastWarning = 0;

  constructor(
    private readonly redis: Pick<Redis, 'eval' | 'quit' | 'disconnect'>,
    private readonly prefix = 'rl:',
  ) {}

  static connect(url: string): RedisRateLimitStore {
    const client = new Redis(url, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 250,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
    });
    const store = new RedisRateLimitStore(client);
    client.on('error', (err: Error) => store.warn(err));
    return store;
  }

  async hit(key: string, limit: number): Promise<HitResult> {
    try {
      const reply = (await this.redis.eval(COUNT_SCRIPT, 1, this.prefix + key, String(WINDOW_MS))) as [number, number];
      const [count, ttlMs] = reply;
      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
      };
    } catch (err) {
      this.warn(err);
      return this.fallback.hit(key, limit);
    }
  }

  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }

  private warn(err: unknown): void {
    const now = Date.now();
    if (now - this.lastWarning < 30_000) return;
    this.lastWarning = now;
    this.logger.warn(`Redis rate limiting unavailable, using per-instance counters (${err instanceof Error ? err.message : 'error'})`);
  }
}

class MemoryStore implements RateLimitStore {
  private readonly limiter = new RateLimiter();
  hit(key: string, limit: number): Promise<HitResult> {
    return Promise.resolve(this.limiter.hit(key, limit));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

export function createRateLimitStore(config: Pick<AppConfig, 'REDIS_URL'>): RateLimitStore {
  return config.REDIS_URL ? RedisRateLimitStore.connect(config.REDIS_URL) : new MemoryStore();
}

/** Runs after the auth guard, so every caller here is identified; public routes are skipped. */
@Injectable()
export class RateLimitGuard implements CanActivate, OnModuleDestroy {
  private readonly store: RateLimitStore;

  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.store = createRateLimitStore(config);
  }

  async onModuleDestroy(): Promise<void> {
    await this.store.close();
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request & { principal?: Principal }>();
    if (!req.principal) return true;
    const limit = this.reflector.getAllAndOverride<number>(RATE_LIMIT, [ctx.getHandler(), ctx.getClass()]) ?? this.config.RATE_LIMIT_PER_MINUTE;
    const key = `${actorOf(req.principal)}:${ctx.getClass().name}.${ctx.getHandler().name}`;
    const result = await this.store.hit(key, limit);
    const res = http.getResponse<Response>();
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      throw new ApiError(429, 'rate_limited', `Too many requests. Retry in ${result.retryAfterSeconds} seconds.`);
    }
    return true;
  }
}
