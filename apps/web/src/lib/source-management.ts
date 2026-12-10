export interface CredentialField {
  key: string;
  label: string;
  secret: boolean;
}

const fields = (...f: [string, string, boolean?][]): CredentialField[] => f.map(([key, label, secret]) => ({ key, label, secret: secret ?? true }));

const CREDENTIAL_FIELDS: Record<string, CredentialField[]> = {
  s3: fields(['access_key_id', 'Access key ID', false], ['secret_access_key', 'Secret access key']),
  postgres: fields(['username', 'Username', false], ['password', 'Password']),
  mysql: fields(['username', 'Username', false], ['password', 'Password']),
  notion: fields(['token', 'Integration token']),
  confluence: fields(['email', 'Account email', false], ['api_token', 'API token']),
  google_drive: fields(['client_email', 'Service account email', false], ['private_key', 'Private key']),
  slack: fields(['token', 'Bot token']),
  github: fields(['token', 'Access token']),
  // REST sources can use other auth styles; replacing with a bearer token covers the common case.
  rest: fields(['token', 'Bearer token']),
};

/** The form fields needed to replace a source's credential, or [] when the type has none (uploads). */
export function credentialFields(type: string): CredentialField[] {
  return CREDENTIAL_FIELDS[type] ?? [];
}

/** Builds the `credential` value for PATCH /v1/sources/:id from the filled-in fields. */
export function buildCredential(type: string, values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = type === 'rest' ? { type: 'bearer' } : {};
  for (const f of credentialFields(type)) out[f.key] = values[f.key] ?? '';
  return out;
}

export function credentialReady(type: string, values: Record<string, string>): boolean {
  const list = credentialFields(type);
  return list.length > 0 && list.every((f) => (values[f.key] ?? '').trim().length > 0);
}

export const SCHEDULE_OPTIONS = [
  { value: '', label: 'Manual only' },
  { value: '15', label: 'Every 15 minutes' },
  { value: '60', label: 'Hourly' },
  { value: '360', label: 'Every 6 hours' },
  { value: '1440', label: 'Daily' },
  { value: '10080', label: 'Weekly' },
] as const;

/** Converts the schedule select value into the API value (null clears the schedule). */
export function scheduleValue(selected: string): number | null {
  return selected === '' ? null : Number(selected);
}

export function describeSchedule(minutes: number | null | undefined): string {
  if (!minutes) return 'Manual only';
  return SCHEDULE_OPTIONS.find((o) => o.value === String(minutes))?.label ?? `Every ${minutes} minutes`;
}

export interface S3Form {
  name: string;
  bucket: string;
  prefix: string;
  region: string;
  endpoint: string;
  access_key_id: string;
  secret_access_key: string;
}
export const emptyS3Form: S3Form = { name: '', bucket: '', prefix: '', region: '', endpoint: '', access_key_id: '', secret_access_key: '' };

export function s3Ready(f: S3Form): boolean {
  const hasOne = Boolean(f.access_key_id.trim()) !== Boolean(f.secret_access_key.trim());
  return Boolean(f.name.trim() && f.bucket.trim().length >= 3 && f.region.trim()) && !hasOne;
}

export function buildS3Source(projectId: string, f: S3Form) {
  const credential = f.access_key_id.trim() ? { access_key_id: f.access_key_id.trim(), secret_access_key: f.secret_access_key.trim() } : undefined;
  return {
    type: 's3',
    project_id: projectId,
    name: f.name.trim(),
    config: {
      bucket: f.bucket.trim(),
      prefix: f.prefix.trim(),
      region: f.region.trim(),
      ...(f.endpoint.trim() ? { endpoint: f.endpoint.trim() } : {}),
    },
    ...(credential ? { credential } : {}),
    schedule_minutes: 1440,
  };
}

export const canRetry = (job: { status: string; trigger: string }) => ['FAILED', 'PARTIAL', 'CANCELLED'].includes(job.status) && job.trigger !== 'TEST';
export const canCancel = (job: { status: string }) => ['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING'].includes(job.status);

/** One line for the Result column: the failure, or the counters. */
export function describeJob(job: { status: string; counters: Record<string, number>; error: { code?: string; message?: string } | null }): string {
  if (job.error) return job.error.message ? `${job.error.message}${job.error.code ? ` (${job.error.code})` : ''}` : (job.error.code ?? 'Failed');
  const c = job.counters;
  return `${c.indexed ?? 0} indexed, ${c.skipped ?? 0} unchanged, ${c.failed ?? 0} failed`;
}

