import { describe, expect, it } from 'vitest';
import { describeTest, isFinished } from './test-result';

const job = (status: string, counters = {}, error: { message?: string } | null = null) => ({ status, counters, error });

describe('describeTest', () => {
  it('reports failures with the reason from the worker', () => {
    expect(describeTest(job('FAILED', {}, { message: 'The database rejected the username or password' }))).toEqual({
      ok: false,
      text: 'The database rejected the username or password',
    });
    expect(describeTest(job('CANCELLED')).text).toBe('Test cancelled');
  });
  it('summarises a Postgres test', () => {
    expect(describeTest(job('SUCCEEDED', { ok: 1, estimated_rows: 12000, over_row_limit: 0 }))).toEqual({ ok: true, text: 'Connection works, about 12,000 rows' });
    expect(describeTest(job('SUCCEEDED', { estimated_rows: 500000, over_row_limit: 1 })).text).toContain('more than the sync limit');
  });
  it('summarises REST and S3 tests', () => {
    expect(describeTest(job('SUCCEEDED', { sample_records: 4, records_with_id: 4, records_with_text: 3 })).text).toContain('4/4 sample records have an ID, 3/4 have text');
    expect(describeTest(job('SUCCEEDED', { sample_records: 0 })).text).toContain('no records yet');
    expect(describeTest(job('SUCCEEDED', { has_objects: 0 })).text).toContain('no files');
  });
});

describe('isFinished', () => {
  it.each([['QUEUED', false], ['RUNNING', false], ['SUCCEEDED', true], ['FAILED', true]])('%s', (s, done) => expect(isFinished(s)).toBe(done));
});
