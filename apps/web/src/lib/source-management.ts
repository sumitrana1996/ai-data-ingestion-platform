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


export interface ConfigField {
  key: string;
  label: string;
  kind: 'text' | 'number' | 'list';
  required?: boolean;
}
const t = (key: string, label: string, required = false): ConfigField => ({ key, label, kind: 'text', required });
const n = (key: string, label: string, required = false): ConfigField => ({ key, label, kind: 'number', required });
const l = (key: string, label: string, required = false): ConfigField => ({ key, label, kind: 'list', required });

const CONFIG_FIELDS: Record<string, ConfigField[]> = {
  s3: [t('bucket', 'Bucket', true), t('prefix', 'Prefix'), t('region', 'Region', true), t('endpoint', 'Endpoint')],
  postgres: [
    t('host', 'Host', true), n('port', 'Port', true), t('database', 'Database', true), t('schema', 'Schema'), t('table', 'Table', true),
    t('id_column', 'ID column', true), l('text_columns', 'Text columns', true), t('title_column', 'Title column'),
    t('watermark_column', 'Updated-at column (syncs only changes)'), n('full_refresh_hours', 'Full refresh every (hours)'),
  ],
  mysql: [
    t('host', 'Host', true), n('port', 'Port', true), t('database', 'Database', true), t('table', 'Table', true),
    t('id_column', 'ID column', true), l('text_columns', 'Text columns', true), t('title_column', 'Title column'),
  ],
  notion: [n('max_pages', 'Max pages')],
  confluence: [t('base_url', 'Site address', true), l('space_keys', 'Space keys'), n('max_pages', 'Max pages')],
  google_drive: [t('folder_id', 'Folder ID', true), n('max_files', 'Max files')],
  slack: [l('channel_ids', 'Channel IDs'), n('days', 'Days of history'), n('max_messages', 'Max messages')],
  github: [l('repos', 'Repositories (owner/name)', true), l('include', 'Include (docs, issues)'), t('api_url', 'API URL (Enterprise)'), n('max_items', 'Max items')],
  rest: [t('url', 'URL', true), t('items_path', 'Records path'), t('id_field', 'ID field', true), l('text_fields', 'Text fields', true), t('title_field', 'Title field')],
};

/** The settings a user can change for a source type; [] for uploads. */
export function configFields(type: string): ConfigField[] {
  return CONFIG_FIELDS[type] ?? [];
}

/** Turns stored config values into the strings shown in the edit form. */
export function configToForm(type: string, config: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of configFields(type)) {
    const v = config[f.key];
    out[f.key] = v === undefined || v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/**
 * Builds the full replacement config: the stored config with the edited fields applied. Fields that are not
 * editable here (SSL mode, pagination and so on) are kept as they are. Empty optional fields are removed.
 */
export function buildConfig(type: string, current: Record<string, unknown>, form: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const f of configFields(type)) {
    const raw = (form[f.key] ?? '').trim();
    if (!raw) {
      delete out[f.key];
    } else if (f.kind === 'number') {
      out[f.key] = Number(raw);
    } else if (f.kind === 'list') {
      out[f.key] = raw.split(',').map((x) => x.trim()).filter(Boolean);
    } else {
      out[f.key] = raw;
    }
  }
  if (type === 'postgres') {
    if (out['watermark_column']) out['sync_mode'] = 'incremental';
    else delete out['sync_mode'];
  }
  // A cleared S3 prefix is still sent, as the API defaults it to ''.
  return out;
}

export function configReady(type: string, form: Record<string, string>): boolean {
  const fields = configFields(type);
  if (fields.length === 0) return false;
  return fields.every((f) => {
    const v = (form[f.key] ?? '').trim();
    if (f.required && !v) return false;
    return f.kind !== 'number' || v === '' || (Number.isInteger(Number(v)) && Number(v) > 0);
  });
}
