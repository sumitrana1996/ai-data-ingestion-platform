import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.js';

describe('ApiError helpers', () => {
  it.each([
    [ApiError.badRequest('x'), 400, 'validation_error'],
    [ApiError.unauthorized(), 401, 'unauthorized'],
    [ApiError.forbidden(), 403, 'forbidden'],
    [ApiError.notFound('Job'), 404, 'not_found'],
    [ApiError.conflict('job_already_active', 'x'), 409, 'job_already_active'],
  ])('%#: maps to status and code', (error, status, code) => {
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
  });

  it('names the resource in not-found messages', () => {
    expect(ApiError.notFound('Source').message).toBe('Source not found');
  });
});
