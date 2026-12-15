/** Pure helpers for the Connections page: how healthy each connected source is, and its look in the lists. */

export interface ConnectedSource {
  id: string;
  name: string;
  type: string;
  status: string;
  status_reason: string | null;
  has_credential?: boolean;
  connection?: { type: 'oauth' | 'manual'; account: string | null } | null;
  pipeline: { id: string; schedule_minutes: number | null } | null;
}

export type Health = 'ok' | 'syncing' | 'reconnect' | 'paused' | 'disconnected';

/** Source types that sign in with a connected account, so a disconnected one can be connected again in one click. */
export const OAUTH_TYPES: readonly string[] = ['google_drive', 'notion', 'slack', 'github'];
export const DISCONNECTED_REASON = 'Disconnected by a user';

/** `activePipelines` holds the pipelines that have a job queued or running. */
export function healthOf(s: ConnectedSource, activePipelines: ReadonlySet<string> = new Set()): Health {
  if (s.status === 'PAUSED' && s.status_reason === DISCONNECTED_REASON && s.has_credential === false) return 'disconnected';
  if (s.status === 'PAUSED') return s.connection?.type === 'oauth' ? 'reconnect' : 'paused';
  return s.pipeline && activePipelines.has(s.pipeline.id) ? 'syncing' : 'ok';
}

export const HEALTH_LABEL: Record<Health, string> = {
  ok: 'Connected',
  syncing: 'Syncing',
  reconnect: 'Reconnect needed',
  paused: 'Paused',
  disconnected: 'Disconnected',
};

export function healthCounts(sources: ConnectedSource[], activePipelines: ReadonlySet<string> = new Set()): Record<Health, number> {
  const counts: Record<Health, number> = { ok: 0, syncing: 0, reconnect: 0, paused: 0, disconnected: 0 };
  for (const s of sources) counts[healthOf(s, activePipelines)] += 1;
  return counts;
}

/** Everything except uploads, which have no account to connect. */
export const connectable = (sources: ConnectedSource[]) => sources.filter((s) => s.type !== 'upload');

export const isManual = (s: ConnectedSource) => s.connection?.type !== 'oauth';

export interface ConnectorInfo {
  type: string;
  label: string;
  letter: string;
  color: string;
  blurb: string;
  /** Which form adds it: app (token or Connect), or its own form, or the Sources page for databases and files. */
  form: 'app' | 's3' | 'rest' | 'sources';
}

export const CONNECTORS: ConnectorInfo[] = [
  { type: 'google_drive', label: 'Google Drive', letter: 'G', color: '#2563eb', blurb: 'Folders and files', form: 'app' },
  { type: 'notion', label: 'Notion', letter: 'N', color: '#0f172a', blurb: 'Pages shared with you', form: 'app' },
  { type: 'slack', label: 'Slack', letter: 'S', color: '#7c3aed', blurb: 'Channels and threads', form: 'app' },
  { type: 'github', label: 'GitHub', letter: 'H', color: '#334155', blurb: 'Docs, issues, pull requests', form: 'app' },
  { type: 'confluence', label: 'Confluence', letter: 'C', color: '#0369a1', blurb: 'Spaces and pages', form: 'app' },
  { type: 's3', label: 'Amazon S3', letter: 'S3', color: '#b45309', blurb: 'Bucket or prefix', form: 's3' },
  { type: 'postgres', label: 'PostgreSQL', letter: 'Pg', color: '#1d4ed8', blurb: 'Table rows', form: 'sources' },
  { type: 'mysql', label: 'MySQL', letter: 'My', color: '#0f766e', blurb: 'Table rows', form: 'sources' },
  { type: 'rest', label: 'REST API', letter: '{}', color: '#475569', blurb: 'Any JSON endpoint', form: 'rest' },
  { type: 'upload', label: 'Upload files', letter: '↑', color: '#0f172a', blurb: 'PDF, Word, text', form: 'sources' },
];

export const connectorInfo = (type: string): ConnectorInfo =>
  CONNECTORS.find((c) => c.type === type) ?? { type, label: type, letter: type.slice(0, 1).toUpperCase(), color: '#475569', blurb: '', form: 'sources' };

/** A source whose connection can be removed: it has a stored key or account (a source with none has nothing to disconnect). */
export const canRemoveConnector = (s: Pick<ConnectedSource, 'has_credential' | 'connection'>) => s.has_credential === true || Boolean(s.connection);

/** What the confirm dialog tells the user, so the wording is the same wherever Remove is offered. */
export function removeConnectorCopy(s: Pick<ConnectedSource, 'name' | 'connection'>, deleteData: boolean): { title: string; body: string; confirm: string } {
  const account = s.connection?.type === 'oauth';
  const creds = account
    ? 'We delete the stored sign-in and ask the provider to revoke our access (Notion has no way to do this, so also remove the integration in Notion).'
    : 'We delete the stored key.';
  return deleteData
    ? {
        title: `Remove ${s.name} and its data?`,
        body: `${creds} The source and every document indexed from it are permanently deleted, so they disappear from search, memory and agents. Its MCP address stops working. This cannot be undone.`,
        confirm: 'Remove and delete data',
      }
    : {
        title: `Remove ${s.name}?`,
        body: `${creds} Syncing stops and the source is paused. Documents already indexed stay searchable, and its MCP address keeps answering from them. Connect an account again later to resume, or delete the source to remove its documents.`,
        confirm: 'Remove connector',
      };
}
