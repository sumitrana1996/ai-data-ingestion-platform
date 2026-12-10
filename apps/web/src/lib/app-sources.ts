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
        config: { folder_id: driveFolderId(v.folder ?? '') },
        credential: { client_email: key?.client_email ?? '', private_key: key?.private_key ?? '' },
      };
    },
  },
];

export function driveFolderId(input: string): string {
  const text = input.trim();
  const match = /\/folders\/([A-Za-z0-9_-]+)/.exec(text);
  return match?.[1] ?? text;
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
