/** SaaS connectors that need only a name and a few fields. One entry per connector. */
export interface AppField {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
  optional?: boolean;
}

export interface AppSource {
  type: string;
  label: string;
  help: string;
  fields: AppField[];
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
];

export function isReady(app: AppSource, values: Record<string, string>): boolean {
  return app.fields.every((f) => f.optional || (values[f.key] ?? '').trim() !== '');
}

/** Builds the API request body for creating an app source. */
export function buildAppSource(app: AppSource, projectId: string, name: string, values: Record<string, string>) {
  const { config, credential } = app.build(values);
  return { type: app.type, project_id: projectId, name: name.trim(), config, credential, schedule_minutes: 1440 };
}
