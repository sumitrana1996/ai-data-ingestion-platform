export type Tone = 'ok' | 'warn' | 'bad' | 'run' | 'mut';

const ACTIVE_JOB = new Set(['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING']);

/** Colour of a job status pill. */
export function jobTone(status: string): Tone {
  if (status === 'SUCCEEDED') return 'ok';
  if (status === 'FAILED') return 'bad';
  if (status === 'PARTIAL') return 'warn';
  if (ACTIVE_JOB.has(status)) return 'run';
  return 'mut';
}

/** "INDEXING" becomes "Indexing". */
export const statusLabel = (status: string): string => status.charAt(0) + status.slice(1).toLowerCase();

export interface HealthSource {
  status: string;
  pipeline: { id: string } | null;
}
export interface HealthJob {
  pipeline_id: string;
  status: string;
  trigger: string;
}

export interface Health {
  total: number;
  syncing: number;
  attention: number;
  paused: number;
  healthy: number;
}

/**
 * Source counts for the overview. A source needs attention when it is in error or its latest job failed;
 * jobs are expected newest first, as the API returns them.
 */
export function sourceHealth(sources: HealthSource[], jobs: HealthJob[]): Health {
  const latest = new Map<string, string>();
  for (const j of jobs) if (j.trigger !== 'TEST' && !latest.has(j.pipeline_id)) latest.set(j.pipeline_id, j.status);
  const h: Health = { total: sources.length, syncing: 0, attention: 0, paused: 0, healthy: 0 };
  for (const s of sources) {
    const last = s.pipeline ? latest.get(s.pipeline.id) : undefined;
    if (s.status === 'PAUSED') h.paused++;
    else if (s.status === 'ERROR' || last === 'FAILED' || last === 'PARTIAL') h.attention++;
    else if (last && ACTIVE_JOB.has(last)) h.syncing++;
    else h.healthy++;
  }
  return h;
}

/** "4 min ago", "3 h ago", "2 d ago"; falls back to the date for older times. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

/** When the pipeline last finished a sync that indexed something (SUCCEEDED or PARTIAL); jobs are newest first. */
export function lastSyncedAt(pipelineId: string | undefined, jobs: (HealthJob & { created_at: string })[]): string | null {
  if (!pipelineId) return null;
  const j = jobs.find((x) => x.pipeline_id === pipelineId && x.trigger !== 'TEST' && (x.status === 'SUCCEEDED' || x.status === 'PARTIAL'));
  return j ? j.created_at : null;
}

/** "Synced 2 h ago" or "Never synced". */
export function freshnessLabel(iso: string | null, now: number = Date.now()): string {
  return iso ? `Synced ${timeAgo(iso, now)}` : 'Never synced';
}
