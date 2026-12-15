/** SaaS connectors that need only a name and a few fields. One entry per connector. */
export interface AppField {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
  optional?: boolean;
  /** Render a multi-line box, for pasted key files. */
  multiline?: boolean;
}

export interface AppSource {
  type: string;
  label: string;
  help: string;
  fields: AppField[];
  /** Returns a message when the filled-in values cannot work, so the form can say why. */
  check?: (values: Record<string, string>) => string | null;
  build: (values: Record<string, string>) => { config: Record<string, unknown>; credential: Record<string, unknown> };
}

export const APP_SOURCES: AppSource[] = [
  {
    type: 'notion',
    label: 'Notion',
    help: 'Create an internal integration at notion.so/my-integrations, copy its token, then share the pages you want indexed with it.',
    fields: [{ key: 'token', label: 'Integration token', placeholder: 'secret_…', secret: true }],
    build: (v) => ({ config: {}, credential: { token: (v.token ?? '').trim() } }),
  },
  {
    type: 'confluence',
    label: 'Confluence Cloud',
    help: 'Use your site address (for example https://acme.atlassian.net/wiki), the email of an Atlassian account that can read the pages, and an API token from id.atlassian.com. Only pages that account can see are indexed.',
    fields: [
      { key: 'base_url', label: 'Site address', placeholder: 'https://acme.atlassian.net/wiki' },
      { key: 'email', label: 'Account email', placeholder: 'you@example.com' },
      { key: 'api_token', label: 'API token', placeholder: 'API token', secret: true },
      { key: 'spaces', label: 'Space keys', placeholder: 'ENG, HR', optional: true },
    ],
    build: (v) => {
      const spaces = (v.spaces ?? '').split(',').map((k) => k.trim()).filter(Boolean);
      return {
        config: { base_url: (v.base_url ?? '').trim(), ...(spaces.length ? { space_keys: spaces } : {}) },
        credential: { email: (v.email ?? '').trim(), api_token: (v.api_token ?? '').trim() },
      };
    },
  },
  {
    type: 'google_drive',
    label: 'Google Drive',
    help: 'Create a service account in Google Cloud, enable the Drive API, share the folder with the service account email (Viewer is enough), then paste the JSON key file. Only the email and private key are kept, encrypted.',
    fields: [
      { key: 'folder', label: 'Folder link or id', placeholder: 'https://drive.google.com/drive/folders/…' },
      { key: 'key', label: 'Service account key (JSON)', placeholder: '{ "client_email": …, "private_key": … }', secret: true, multiline: true },
    ],
    check: (v) => (parseServiceAccount(v.key ?? '') || !(v.key ?? '').trim() ? null : 'That is not a service account key file'),
    build: (v) => {
      const key = parseServiceAccount(v.key ?? '');
      return {
        config: { folder_id: driveFolderId(v.folder ?? '') || 'root' },
        credential: { client_email: key?.client_email ?? '', private_key: key?.private_key ?? '' },
      };
    },
  },
  {
    type: 'slack',
    label: 'Slack',
    help: 'Create a Slack app with the scopes channels:read, channels:history (add groups:read and groups:history for private channels, users:read for names), install it, invite the bot to the channels to index, and paste its bot token. Each channel and day becomes one searchable document.',
    fields: [
      { key: 'token', label: 'Bot token', placeholder: 'xoxb-…', secret: true },
      { key: 'channels', label: 'Channel ids', placeholder: 'C0123ABCD, C0456EFGH', optional: true },
      { key: 'days', label: 'Days of history', placeholder: '30', optional: true },
    ],
    check: (v) => {
      const days = (v.days ?? '').trim();
      return days !== '' && !(Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 365)
        ? 'Days of history must be a whole number from 1 to 365'
        : null;
    },
    build: (v) => {
      const channels = splitList(v.channels);
      const days = (v.days ?? '').trim();
      return {
        config: { ...(channels.length ? { channel_ids: channels } : {}), ...(days ? { days: Number(days) } : {}) },
        credential: { token: (v.token ?? '').trim() },
      };
    },
  },
  {
    type: 'github',
    label: 'GitHub',
    help: 'Use a personal access token with read access to Contents, Issues and Pull requests on the repositories. Documentation files (Markdown and text) and issues and pull requests with their comments are indexed.',
    fields: [
      { key: 'repos', label: 'Repositories', placeholder: 'owner/name, owner/other' },
      { key: 'token', label: 'Access token', placeholder: 'ghp_… or github_pat_…', secret: true },
      { key: 'api_url', label: 'API address', placeholder: 'https://github.example.com/api/v3 (Enterprise only)', optional: true },
    ],
    check: (v) => {
      const bad = splitList(v.repos).filter((r) => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r));
      return bad.length ? `Repositories must look like owner/name (${bad[0]})` : null;
    },
    build: (v) => {
      const api = (v.api_url ?? '').trim();
      const repos = splitList(v.repos);
      return {
        // No names typed (only possible after Connect): index every repository the account can read.
        config: { repos, ...(repos.length ? {} : { all_repos: true }), ...(api ? { api_url: api } : {}) },
        credential: { token: (v.token ?? '').trim() },
      };
    },
  },
];

export function splitList(text: string | undefined): string[] {
  return (text ?? '').split(/[\s,]+/).filter(Boolean);
}

export function driveFolderId(input: string): string {
  const text = input.trim();
  const match = /\/folders\/([A-Za-z0-9_-]+)/.exec(text) ?? /[?&]id=([A-Za-z0-9_-]+)/.exec(text);
  if (match) return match[1]!;
  // Any other Drive address (home, My Drive, shared with me) means the whole drive.
  return /^https?:\/\/(drive|docs)\.google\.com\//i.test(text) ? 'root' : text;
}

export function parseServiceAccount(text: string): { client_email: string; private_key: string } | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { client_email, private_key } = parsed as Record<string, unknown>;
    return typeof client_email === 'string' && typeof private_key === 'string' ? { client_email, private_key } : null;
  } catch {
    return null;
  }
}

export function isReady(app: AppSource, values: Record<string, string>): boolean {
  return app.fields.every((f) => f.optional || (values[f.key] ?? '').trim() !== '') && !app.check?.(values);
}

/** Builds the API request body for creating an app source. */
export function buildAppSource(app: AppSource, projectId: string, name: string, values: Record<string, string>) {
  const { config, credential } = app.build(values);
  return { type: app.type, project_id: projectId, name: name.trim(), config, credential, schedule_minutes: 1440 };
}

/** Connectors that can be connected with the Connect button; the secret fields are not asked for then. */
export const OAUTH_TYPES = ['google_drive', 'notion', 'slack', 'github'] as const;

/** Fields to ask for after the account is connected: everything except the secrets the provider hands over itself. */
export function oauthFields(app: AppSource): AppField[] {
  // After Connect the account itself can be searched, so the folder (Drive) and repositories (GitHub) may be left empty.
  return app.fields.filter((f) => !f.secret).map((f) => (['folder', 'repos'].includes(f.key) && ['google_drive', 'github'].includes(app.type) ? { ...f, optional: true } : f));
}

export function isReadyOAuth(app: AppSource, values: Record<string, string>): boolean {
  return oauthFields(app).every((f) => f.optional || (values[f.key] ?? '').trim() !== '') && !app.check?.({ ...values, key: values.key ?? '' });
}

/** Builds the API request body for a source that uses a connection made with the Connect button. */
export function buildOAuthSource(app: AppSource, projectId: string, name: string, values: Record<string, string>, credentialId: string) {
  const { config } = app.build(values);
  return { type: app.type, project_id: projectId, name: name.trim(), config, oauth_credential_id: credentialId, schedule_minutes: 1440 };
}
