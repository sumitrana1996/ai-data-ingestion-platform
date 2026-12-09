import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { actorOf, type Principal } from '../auth/principal.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { ApiError } from './errors.js';

export const RATE_LIMIT = 'rate:limit';

/** Overrides the per-minute limit for one route, for example a stricter limit on uploads. */
export const RateLimit = (perMinute: number) => SetMetadata(RATE_LIMIT, perMinute);

const WINDOW_MS = 60_000;

/**
 * Fixed-window limiter keyed by caller and route. Counters live in this process's memory, so with N API
 * instances the effective limit is up to N times higher; move the counters to Redis if exact limits matter.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  hit(key: string, limit: number): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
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

/** Runs after the auth guard, so every caller here is identified; public routes are skipped. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly limiter = new RateLimiter();

  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request & { principal?: Principal }>();
    if (!req.principal) return true;
    const limit = this.reflector.getAllAndOverride<number>(RATE_LIMIT, [ctx.getHandler(), ctx.getClass()]) ?? this.config.RATE_LIMIT_PER_MINUTE;
    const key = `${actorOf(req.principal)}:${ctx.getClass().name}.${ctx.getHandler().name}`;
    const result = this.limiter.hit(key, limit);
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
