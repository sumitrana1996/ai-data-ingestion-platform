import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const VALID = /^[A-Za-z0-9._-]{1,128}$/;

export function requestId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const id = incoming && VALID.test(incoming) ? incoming : `req_${randomUUID()}`;
  (req as Request & { id: string }).id = id;
  res.setHeader('x-request-id', id);
  next();
}

export function getRequestId(req: Request): string {
  return (req as Request & { id?: string }).id ?? 'unknown';
}
