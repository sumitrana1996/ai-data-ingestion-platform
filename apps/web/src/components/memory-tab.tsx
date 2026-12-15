'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { type Me, can } from '@/lib/permissions';
import { MemoryHygiene } from './memory-hygiene';

interface Fact {
  id: string;
  content: string;
  context: string;
  tags: string[];
  status: 'ACTIVE' | 'SUPERSEDED' | 'DELETED';
  saved_by: string;
  created_at: string;
  documents: { id: string; title: string | null }[];
}
interface Page {
  data: Fact[];
  next_cursor: string | null;
}

export function MemoryTab({ projectId, me }: { projectId: string; me: Me | null }) {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const [status, setStatus] = useState<'ACTIVE' | 'SUPERSEDED' | 'DELETED'>('ACTIVE');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({ status, limit: '30' });
        if (q.trim()) params.set('q', q.trim());
        if (tag.trim()) params.set('tag', tag.trim());
        if (cursor) params.set('cursor', cursor);
        const page = await api<Page>(`/v1/projects/${projectId}/memory?${params}`);
        setFacts((cur) => (cursor ? [...cur, ...page.data] : page.data));
        setNext(page.next_cursor);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [projectId, q, tag, status],
  );
  useEffect(() => {
    void load();
  }, [load]);

  async function forget(id: string) {
    if (!confirm('Delete this fact? Agents will no longer recall it.')) return;
    try {
      await api(`/v1/projects/${projectId}/memory/facts/${id}`, { method: 'DELETE' });
      setFacts((cur) => cur.filter((f) => f.id !== id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <>
    <MemoryHygiene projectId={projectId} me={me} onChanged={() => void load()} />
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Memory bank</h3>
      <p className="muted">
        Short durable facts saved by your agents. Full documents stay under Sources &amp; documents; a fact can point to them.
      </p>
      <div className="row">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search text" aria-label="Search facts" />
        <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="Tag, e.g. project:ingest" aria-label="Filter by tag" />
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Status">
          <option value="ACTIVE">Current</option>
          <option value="SUPERSEDED">Replaced (history)</option>
          <option value="DELETED">Deleted</option>
        </select>
      </div>
      {error && <p className="bad" role="alert">{error}</p>}
      {facts.length === 0 && !loading ? (
        <p className="muted">No facts here yet. Connect an agent under Connect agents, then ask it to remember something.</p>
      ) : (
        <table>
          <thead><tr><th>Fact</th><th>Context</th><th>Tags</th><th>Saved</th><th /></tr></thead>
          <tbody>
            {facts.map((f) => (
              <tr key={f.id}>
                <td>
                  {f.content}
                  {f.documents.length > 0 && (
                    <div className="muted">Documents: {f.documents.map((d) => d.title ?? d.id).join(', ')}</div>
                  )}
                </td>
                <td className="muted">{f.context}</td>
                <td>{f.tags.map((t) => <span key={t} className="badge" style={{ marginRight: 4 }}>{t}</span>)}</td>
                <td className="muted">{new Date(f.created_at).toLocaleString()}</td>
                <td>{f.status === 'ACTIVE' && can(me, 'memory:write') && <button className="link" onClick={() => void forget(f.id)}>Delete</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && <button className="link" disabled={loading} onClick={() => void load(next)}>Load more</button>}
    </div>
    </>
  );
}
