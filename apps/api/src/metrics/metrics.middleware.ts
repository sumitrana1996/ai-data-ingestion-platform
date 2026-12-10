import type { NextFunction, Request, Response } from 'express';
import type { MetricsService } from './metrics.service.js';

const SKIPPED = new Set(['/metrics', '/health']);

/**
 * Times every request. The label is the route pattern (for example /v1/sources/:sourceId), never the real
 * path, so ids cannot blow up the number of series; requests that match no route share one label.
 */
export function requestTimer(metrics: MetricsService) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const pattern = req.route && typeof req.route.path === 'string' ? `${req.baseUrl}${req.route.path}` : 'unmatched';
      if (SKIPPED.has(pattern)) return;
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      metrics.observeRequest(req.method, pattern, res.statusCode, seconds);
    });
    next();
  };
}
