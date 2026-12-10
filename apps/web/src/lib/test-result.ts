export interface TestJob {
  status: string;
  counters: Record<string, number>;
  error: { code?: string; message?: string } | null;
}

export const isFinished = (status: string) => !['QUEUED', 'RUNNING'].includes(status);

/** One human sentence describing what a finished connection test found. */
export function describeTest(job: TestJob): { ok: boolean; text: string } {
  if (job.status !== 'SUCCEEDED') {
    return { ok: false, text: job.error?.message ?? `Test ${job.status.toLowerCase()}` };
  }
  const c = job.counters;
  const parts = ['Connection works'];
  if (c.estimated_rows !== undefined) {
    parts.push(`about ${c.estimated_rows.toLocaleString()} rows`);
    if (c.over_row_limit) parts.push('more than the sync limit, so use a view to narrow it');
  } else if (c.sample_records !== undefined) {
    parts.push(
      c.sample_records === 0
        ? 'the API returned no records yet'
        : `${c.records_with_id}/${c.sample_records} sample records have an ID, ${c.records_with_text}/${c.sample_records} have text`,
    );
  } else if (c.has_objects !== undefined) {
    parts.push(c.has_objects ? 'files found' : 'no files under that prefix yet');
  }
  return { ok: true, text: parts.join(', ') };
}
