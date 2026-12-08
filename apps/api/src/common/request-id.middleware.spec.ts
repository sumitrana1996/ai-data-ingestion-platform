import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { getRequestId, requestId } from './request-id.middleware.js';

function call(header?: string) {
  const req = { header: (name: string) => (name === 'x-request-id' ? header : undefined) } as unknown as Request;
  const res = { setHeader: vi.fn() } as unknown as Response & { setHeader: ReturnType<typeof vi.fn> };
  const next = vi.fn() as NextFunction;
  requestId(req, res, next);
  return { req, res, next };
}

describe('requestId middleware', () => {
  it('keeps a well-formed incoming id and echoes it back', () => {
    const { req, res, next } = call('trace-123.abc');
    expect(getRequestId(req)).toBe('trace-123.abc');
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'trace-123.abc');
    expect(next).toHaveBeenCalled();
  });

  it('generates an id when none is sent', () => {
    expect(getRequestId(call().req)).toMatch(/^req_[0-9a-f-]{36}$/);
  });

  it('replaces ids that could inject into logs or headers', () => {
    expect(getRequestId(call('bad id\nwith newline').req)).toMatch(/^req_/);
    expect(getRequestId(call('x'.repeat(200)).req)).toMatch(/^req_/);
  });
});
