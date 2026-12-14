/** Pure helpers for the Connections page: how healthy each connected source is, and its look in the lists. */

export interface ConnectedSource {
  id: string;
  name: string;
  type: string;
  status: string;
  status_reason: string | null;
  connection?: { type: 'oauth' | 'manual'; account: string | null } | null;
  pipeline: { id: string; schedule_minutes: number | null } | null;
}

export type Health = 'ok' | 'syncing' | 'reconnect' | 'paused';

/** `activePipelines` holds the pipelines that have a job queued or running. */
export function healthOf(s: ConnectedSource, activePipelines: ReadonlySet<string> = new Set()): Health {
  if (s.status === 'PAUSED') return s.connection?.type === 'oauth' ? 'reconnect' : 'paused';
  return s.pipeline && activePipelines.has(s.pipeline.id) ? 'syncing' : 'ok';
}

export const HEALTH_LABEL: Record<Health, string> = {
  ok: 'Connected',
  syncing: 'Syncing',
  reconnect: 'Reconnect needed',
  paused: 'Paused',
};

export function healthCounts(sources: ConnectedSource[], activePipelines: ReadonlySet<string> = new Set()): Record<Health, number> {
  const counts: Record<Health, number> = { ok: 0, syncing: 0, reconnect: 0, paused: 0 };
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
