'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { type Me, can } from '@/lib/permissions';
import { PageLoader } from './fx';

interface Health {
  status: 'ok' | 'attention';
  issues: string[];
  facts: number;
  last_retain_at: string | null;
  last_backup_at: string | null;
  last_backup_facts: number | null;
  last_brief_at: string | null;
  calls_24h: number;
  failed_24h: number;
  recall_p50_ms: number | null;
  recall_p95_ms: number | null;
  facts_without_embedding: number;
}
interface Brief {
  date: string;
  fact_count: number;
  body: string;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Never');

export function BrainTab({ projectId, me }: { projectId: string; me: Me | null }) {
  const [health, setHealth] = useState<Health | null>(null);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const base = `/v1/projects/${projectId}/memory`;

  const load = useCallback(async () => {
    try {
      setHealth(await api<Health>(`${base}/health`));
      setBrief(await api<Brief>(`${base}/brief`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [base]);
  useEffect(() => {
    void load();
  }, [load]);

  async function backupNow() {
    setError('');
    try {
      await post(`${base}/jobs/run`);
      setNote('Backup and brief are up to date.');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function restore(file: File | undefined) {
    if (!file) return;
    setError('');
    try {
      const r = await post<{ imported: number; skipped: number }>(`${base}/import`, { ndjson: await file.text() });
      setNote(`Restored ${r.imported} facts, skipped ${r.skipped} that were already there.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (error && !health) return <p className="bad" role="alert">{error}</p>;
  if (!health) return <PageLoader />;
  return (
    <>
      {error && <p className="bad" role="alert">{error}</p>}
      {note && <p className="ok" role="status">{note}</p>}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Brain health {health.status === 'ok' ? <span className="pill ok">All good</span> : <span className="pill warn">Needs attention</span>}</h3>
        {health.issues.length > 0 && <ul>{health.issues.map((i) => <li key={i} className="warn">{i}</li>)}</ul>}
        <table>
          <tbody>
            <tr><td>Facts in the bank</td><td>{health.facts}</td></tr>
            <tr><td>Last fact saved</td><td>{when(health.last_retain_at)}</td></tr>
            <tr><td>Last backup</td><td>{when(health.last_backup_at)}{health.last_backup_facts !== null && <span className="muted"> ({health.last_backup_facts} facts)</span>}</td></tr>
            <tr><td>Last brief</td><td>{when(health.last_brief_at)}</td></tr>
            <tr><td>Memory calls, last 24 hours</td><td>{health.calls_24h}{health.failed_24h > 0 && <span className="bad"> ({health.failed_24h} failed)</span>}</td></tr>
            <tr><td>Recall time (median, 95th percentile)</td><td>{health.recall_p50_ms === null ? 'No recalls yet' : `${health.recall_p50_ms} ms, ${health.recall_p95_ms} ms`}</td></tr>
            <tr><td>Facts found by keyword only</td><td>{health.facts_without_embedding}</td></tr>
          </tbody>
        </table>
        <div className="row" style={{ marginTop: 8 }}>
          {can(me, 'projects:write') && <button onClick={() => void backupNow()}>Back up now</button>}
          <a className="link" href={`/api/proxy${base}/export`} download={`memory-${projectId}.ndjson`}>Download export</a>
          {can(me, 'memory:write') && (
            <label className="link">Restore from export <input type="file" accept=".ndjson,.jsonl,.txt" hidden onChange={(e) => void restore(e.target.files?.[0])} /></label>
          )}
        </div>
        <p className="muted">Backups run daily and keep the newest 14. Restore skips facts that are already in the bank.</p>
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Latest recall brief{brief && <span className="muted"> · {brief.date}</span>}</h3>
        <p className="muted">Agents read this at the start of a session with <code>get_brief</code>.</p>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{brief?.body}</pre>
      </div>
    </>
  );
}
