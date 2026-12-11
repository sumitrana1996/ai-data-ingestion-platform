import { describe, expect, it } from 'vitest';
import {
  buildCredential, buildS3Source, canCancel, canRetry, credentialFields, credentialReady, describeJob,
  describeSchedule, emptyS3Form, s3Ready, scheduleValue,
} from './source-management';

describe('credentials', () => {
  it('has fields for every credentialed type and none for uploads', () => {
    for (const t of ['s3', 'postgres', 'mysql', 'notion', 'confluence', 'google_drive', 'slack', 'github', 'rest']) {
      expect(credentialFields(t).length).toBeGreaterThan(0);
    }
    expect(credentialFields('upload')).toEqual([]);
    expect(credentialReady('upload', {})).toBe(false);
  });
  it('builds the API shape per type', () => {
    expect(buildCredential('postgres', { username: 'u', password: 'p', extra: 'x' })).toEqual({ username: 'u', password: 'p' });
    expect(buildCredential('rest', { token: 't' })).toEqual({ type: 'bearer', token: 't' });
    expect(buildCredential('github', { token: 'ghp' })).toEqual({ token: 'ghp' });
  });
  it('needs every field', () => {
    expect(credentialReady('postgres', { username: 'u' })).toBe(false);
    expect(credentialReady('postgres', { username: 'u', password: ' ' })).toBe(false);
    expect(credentialReady('postgres', { username: 'u', password: 'p' })).toBe(true);
  });
});

describe('schedules', () => {
  it('maps the select to API values and back to text', () => {
    expect(scheduleValue('')).toBeNull();
    expect(scheduleValue('60')).toBe(60);
    expect(describeSchedule(null)).toBe('Manual only');
    expect(describeSchedule(1440)).toBe('Daily');
    expect(describeSchedule(90)).toBe('Every 90 minutes');
  });
});

describe('S3 form', () => {
  const ok = { ...emptyS3Form, name: 'Docs', bucket: 'my-bucket', region: 'ap-south-1' };
  it('needs name, bucket and region, and both or neither key', () => {
    expect(s3Ready(emptyS3Form)).toBe(false);
    expect(s3Ready(ok)).toBe(true);
    expect(s3Ready({ ...ok, bucket: 'ab' })).toBe(false);
    expect(s3Ready({ ...ok, access_key_id: 'AKIA' })).toBe(false);
    expect(s3Ready({ ...ok, access_key_id: 'AKIA', secret_access_key: 's' })).toBe(true);
  });
  it('omits optional parts and trims', () => {
    expect(buildS3Source('p1', { ...ok, name: ' Docs ', prefix: ' a/ ' })).toEqual({
      type: 's3', project_id: 'p1', name: 'Docs', config: { bucket: 'my-bucket', prefix: 'a/', region: 'ap-south-1' }, schedule_minutes: 1440,
    });
    const full = buildS3Source('p1', { ...ok, endpoint: 'https://minio.local', access_key_id: 'K', secret_access_key: 'S' });
    expect(full.config.endpoint).toBe('https://minio.local');
    expect(full.credential).toEqual({ access_key_id: 'K', secret_access_key: 'S' });
  });
});

describe('jobs', () => {
  it('allows retry only for finished failures that are not tests', () => {
    expect(canRetry({ status: 'FAILED', trigger: 'MANUAL' })).toBe(true);
    expect(canRetry({ status: 'CANCELLED', trigger: 'SCHEDULE' })).toBe(true);
    expect(canRetry({ status: 'FAILED', trigger: 'TEST' })).toBe(false);
    expect(canRetry({ status: 'PARTIAL', trigger: 'MANUAL' })).toBe(true);
    expect(canRetry({ status: 'SUCCEEDED', trigger: 'MANUAL' })).toBe(false);
  });
  it('allows cancel only for active jobs', () => {
    expect(canCancel({ status: 'QUEUED' })).toBe(true);
    expect(canCancel({ status: 'RUNNING' })).toBe(true);
    expect(canCancel({ status: 'INDEXING' })).toBe(true);
    expect(canCancel({ status: 'FAILED' })).toBe(false);
  });
  it('describes errors with their code and counters otherwise', () => {
    expect(describeJob({ status: 'FAILED', counters: {}, error: { code: 'bucket_not_found', message: 'No such bucket' } })).toBe('No such bucket (bucket_not_found)');
    expect(describeJob({ status: 'FAILED', counters: {}, error: { code: 'x', message: '' } })).toBe('x');
    expect(describeJob({ status: 'SUCCEEDED', counters: { indexed: 3 }, error: null })).toBe('3 indexed, 0 unchanged, 0 failed');
  });
});
