'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { describeAction, describeActor } from '@/lib/permissions';

interface Entry {
  id: string;
  actor: string;
  action: string;
  target: string;
  created_at: string;
}
interface Page {
  data: Entry[];
  next_before: string | null;
}

export function ActivityTab() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [members, setMembers] = useState<{ user_id: string; name: string | null; email: string | null }[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (before?: string) => {
    setLoading(true);
    try {
      const page = await api<Page>(`/v1/audit-logs?limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      setEntries((cur) => (before ? [...cur, ...page.data] : page.data));
      setNext(page.next_before);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    api<{ data: typeof members }>('/v1/members').then((r) => setMembers(r.data), () => undefined);
  }, [load]);

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Activity</h3>
      <p className="muted">Who changed what in this organization, newest first. Secrets are never recorded.</p>
      {error && <p className="bad" role="alert">{error}</p>}
      {entries.length === 0 && !loading ? <p className="muted">Nothing yet.</p> : (
        <table>
          <thead><tr><th>When</th><th>Who</th><th>What</th><th>Target</th></tr></thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="muted">{new Date(e.created_at).toLocaleString()}</td>
                <td>{describeActor(e.actor, members)}</td>
                <td>{describeAction(e.action)}</td>
                <td className="muted">{e.target}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && <button className="link" disabled={loading} onClick={() => void load(next)}>Load more</button>}
    </div>
  );
}
