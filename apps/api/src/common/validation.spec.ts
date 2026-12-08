import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApiError } from './errors.js';
import { parse } from './validation.js';

const schema = z.object({ name: z.string().min(1), config: z.object({ bucket: z.string() }) });

describe('parse', () => {
  it('returns the parsed value', () => {
    expect(parse(schema, { name: 'a', config: { bucket: 'b' } })).toEqual({ name: 'a', config: { bucket: 'b' } });
  });

  it('throws a 400 ApiError with one entry per invalid field', () => {
    try {
      parse(schema, { name: '', config: {} });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiError = err as ApiError;
      expect(apiError.status).toBe(400);
      expect(apiError.code).toBe('validation_error');
      expect(apiError.details).toEqual([
        expect.objectContaining({ path: 'name' }),
        expect.objectContaining({ path: 'config.bucket' }),
      ]);
    }
  });
});
