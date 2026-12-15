'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { type Me, can } from '@/lib/permissions';

interface HFact {
  id: string;
  content: string;
  tags: string[];
  created_at: string;
}
interface Pair {
  key: string;
  kind: 'duplicate' | 'conflict';
  reason: string;
  a: HFact;
  b: HFact;
}
interface Stale extends HFact {
  age_days: number;
}
interface Report {
  scanned: number;
  total: number;
  stale_after_days: number;
  pairs: Pair[];
  stale: Stale[];
}

/** Review queue for the memory bank: facts that repeat, contradict each other or have gone stale. */
export function MemoryHygiene({ projectId, me, onChanged }: { projectId: string; me: Me | null; onChanged: () => void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [merging, setMerging] = useState<{ pair: Pair; text: string } | null>(null);
  const canWrite = can(me, 'memory:write');
  const base = `/v1/projects/${projectId}/memory`;

  const load = useCallback(async () => {
    try {
      setReport(await api<Report>(`${base}/hygiene`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [base]);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(body: object) {
    setBusy(true);
    setError('');
    try {
      await post(`${base}/hygiene/resolve`, body);
      setMerging(null);
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this fact? Agents will no longer recall it.')) return;
    setBusy(true);
    setError('');
    try {
      await api(`${base}/facts/${id}`, { method: 'DELETE' });
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!report) return error ? <p className="bad" role="alert">{error}</p> : null;
  const issues = report.pairs.length + report.stale.length;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Memory hygiene</h3>
      {issues === 0 ? (
        <p className="muted">The bank is clean: no repeated, contradicting or stale facts among {report.total} current facts.</p>
      ) : (
        <p className="muted">
          {report.pairs.length} pair{report.pairs.length === 1 ? '' : 's'} to review and {report.stale.length} stale fact{report.stale.length === 1 ? '' : 's'} (older than {report.stale_after_days} days).
          Agents recall every current fact, so a wrong one can mislead them.
        </p>
      )}
      {error && <p className="bad" role="alert">{error}</p>}
      {report.pairs.map((p) => (
        <div key={p.key} className="card" style={{ marginBottom: 8 }}>
          <span className={p.kind === 'conflict' ? 'badge bad' : 'badge'}>{p.kind === 'conflict' ? 'Possible conflict' : 'Duplicate'}</span>{' '}
          <span className="muted">{p.reason}</span>
          {[p.a, p.b].map((f, i) => (
            <p key={f.id} style={{ margin: '8px 0' }}>
              <strong>{i === 0 ? 'A' : 'B'}.</strong> {f.content} <span className="muted">({new Date(f.created_at).toLocaleDateString()})</span>
              {canWrite && <> <button className="link" disabled={busy} onClick={() => void remove(f.id)}>Delete</button></>}
            </p>
          ))}
          {canWrite && merging?.pair.key !== p.key && (
            <div className="row">
              <button disabled={busy} onClick={() => void run({ action: 'keep', keep_id: p.a.id, drop_id: p.b.id })}>Keep A, replace B</button>
              <button disabled={busy} onClick={() => void run({ action: 'keep', keep_id: p.b.id, drop_id: p.a.id })}>Keep B, replace A</button>
              <button disabled={busy} onClick={() => setMerging({ pair: p, text: p.b.content })}>Merge into one…</button>
              <button disabled={busy} onClick={() => void run({ action: 'keep_both', ids: [p.a.id, p.b.id] })}>Both are right</button>
            </div>
          )}
          {merging?.pair.key === p.key && (
            <div>
              <textarea
                value={merging.text}
                onChange={(e) => setMerging({ pair: p, text: e.target.value })}
                rows={3}
                maxLength={600}
                aria-label="Merged fact"
                style={{ width: '100%' }}
              />
              <div className="row">
                <button
                  className="primary"
                  disabled={busy || merging.text.trim().length < 10}
                  onClick={() => void run({ action: 'merge', ids: [p.a.id, p.b.id], content: merging.text, context: 'merged in memory hygiene review' })}
                >
                  Save merged fact
                </button>
                <button disabled={busy} onClick={() => setMerging(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      ))}
      {report.stale.length > 0 && (
        <>
          <h4>Stale facts</h4>
          <table>
            <thead><tr><th>Fact</th><th>Age</th><th /></tr></thead>
            <tbody>
              {report.stale.map((f) => (
                <tr key={f.id}>
                  <td>{f.content}</td>
                  <td className="muted">{f.age_days} days</td>
                  <td>{canWrite && <button className="link" disabled={busy} onClick={() => void remove(f.id)}>Delete</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">Still true? Leave it. To replace a stale fact, ask an agent to supersede it or delete it here.</p>
        </>
      )}
      {report.total > report.scanned && <p className="muted">Checked the newest {report.scanned} of {report.total} facts.</p>}
    </div>
  );
}
