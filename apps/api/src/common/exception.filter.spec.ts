import { type ArgumentsHost, HttpException, Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './errors.js';
import { ApiExceptionFilter } from './exception.filter.js';

function run(exception: unknown) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const host = {
    switchToHttp: () => ({ getRequest: () => ({ id: 'req_test' }), getResponse: () => res }),
  } as unknown as ArgumentsHost;
  new ApiExceptionFilter().catch(exception, host);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0] };
}

describe('ApiExceptionFilter', () => {
  it('renders ApiError with code, message, request id and details', () => {
    const { status, body } = run(ApiError.conflict('job_already_active', 'Busy', { job_id: 'j1' }));
    expect(status).toBe(409);
    expect(body).toEqual({
      error: { code: 'job_already_active', message: 'Busy', request_id: 'req_test', details: { job_id: 'j1' } },
    });
  });

  it('omits details when there are none', () => {
    expect(run(ApiError.notFound('Job')).body.error).not.toHaveProperty('details');
  });

  it('maps framework 404s to not_found', () => {
    const { status, body } = run(new HttpException('Cannot GET /nope', 404));
    expect(status).toBe(404);
    expect(body.error.code).toBe('not_found');
  });

  it('hides unexpected errors behind a generic 500 and logs them', () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { status, body } = run(new Error('db password is hunter2'));
    expect(status).toBe(500);
    expect(body.error.code).toBe('internal_error');
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
