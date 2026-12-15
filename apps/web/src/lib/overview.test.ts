import { describe, expect, it } from 'vitest';
import { freshnessLabel, jobTone, lastSyncedAt, sourceHealth, statusLabel, timeAgo } from './overview';

describe('overview helpers', () => {
  it('maps job statuses to tones', () => {
    expect(jobTone('SUCCEEDED')).toBe('ok');
    expect(jobTone('FAILED')).toBe('bad');
    expect(jobTone('PARTIAL')).toBe('warn');
    expect(jobTone('INDEXING')).toBe('run');
    expect(jobTone('CANCELLED')).toBe('mut');
    expect(statusLabel('INDEXING')).toBe('Indexing');
  });
  it('counts source health from status and the latest real job', () => {
    const sources = [
      { status: 'ACTIVE', pipeline: { id: 'p1' } },
      { status: 'ACTIVE', pipeline: { id: 'p2' } },
      { status: 'ACTIVE', pipeline: { id: 'p3' } },
      { status: 'PAUSED', pipeline: { id: 'p4' } },
      { status: 'ERROR', pipeline: null },
      { status: 'ACTIVE', pipeline: { id: 'p5' } },
    ];
    const jobs = [
      { pipeline_id: 'p1', status: 'SUCCEEDED', trigger: 'MANUAL' },
      { pipeline_id: 'p2', status: 'RUNNING', trigger: 'SCHEDULE' },
      { pipeline_id: 'p3', status: 'FAILED', trigger: 'SCHEDULE' },
      { pipeline_id: 'p3', status: 'SUCCEEDED', trigger: 'SCHEDULE' },
      { pipeline_id: 'p5', status: 'FAILED', trigger: 'TEST' },
    ];
    expect(sourceHealth(sources, jobs)).toEqual({ total: 6, healthy: 2, syncing: 1, attention: 2, paused: 1 });
  });
  it('words relative times', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    expect(timeAgo('2026-12-14T11:59:40Z', now)).toBe('just now');
    expect(timeAgo('2026-12-14T11:56:00Z', now)).toBe('4 min ago');
    expect(timeAgo('2026-12-14T09:00:00Z', now)).toBe('3 h ago');
    expect(timeAgo('2026-12-12T12:00:00Z', now)).toBe('2 d ago');
  });
  it('finds the last useful sync and words it for people', () => {
    const jobs = [
      { pipeline_id: 'p1', status: 'FAILED', trigger: 'MANUAL', created_at: '2026-12-15T10:00:00Z' },
      { pipeline_id: 'p1', status: 'SUCCEEDED', trigger: 'SCHEDULE', created_at: '2026-12-15T08:00:00Z' },
      { pipeline_id: 'p2', status: 'SUCCEEDED', trigger: 'TEST', created_at: '2026-12-15T09:00:00Z' },
    ];
    expect(lastSyncedAt('p1', jobs)).toBe('2026-12-15T08:00:00Z');
    expect(lastSyncedAt('p2', jobs)).toBeNull();
    expect(lastSyncedAt(undefined, jobs)).toBeNull();
    expect(freshnessLabel(null)).toBe('Never synced');
    expect(freshnessLabel('2026-12-15T08:00:00Z', new Date('2026-12-15T10:00:00Z').getTime())).toBe('Synced 2 h ago');
  });
});
