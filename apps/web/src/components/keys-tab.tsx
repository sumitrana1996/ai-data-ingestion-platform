'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { McpCard } from './mcp-card';

interface Key {
  id: string;
  name: string;
  prefix: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export function KeysTab({ projectId }: { projectId: string }) {
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      setKeys((await api<{ data: Key[] }>(`/v1/projects/${projectId}/api-keys`)).data);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [projectId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function create() {
    setError('');
    try {
      const res = await post<{ key: string }>(`/v1/projects/${projectId}/api-keys`, { name });
      setSecret(res.key);
      setName('');
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function revoke(id: string) {
    if (!confirm('Revoke this key? Anything using it stops working immediately.')) return;
    try {
      await api(`/v1/projects/${projectId}/api-keys/${id}`, { method: 'DELETE' });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <>
      {error && <p className="bad" role="alert">{error}</p>}
      <div className="card">
        <p className="muted">Keys let your applications call the search API: <code>Authorization: Bearer sk_…</code></p>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Key name, e.g. support-bot" />
          <button className="primary" disabled={!name.trim()} onClick={create}>Create key</button>
        </div>
        {secret && (
          <p>
            Copy this key now, it won't be shown again:<br />
            <code>{secret}</code>
          </p>
        )}
      </div>
      <div className="card">
        <table>
          <thead><tr><th>Name</th><th>Key</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td><code>{k.prefix}…</code></td>
                <td className="muted">{k.revoked_at ? 'Revoked' : k.last_used_at ? new Date(k.last_used_at).toLocaleString() : 'Never'}</td>
                <td>{!k.revoked_at && <button className="link" onClick={() => void revoke(k.id)}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <McpCard projectId={projectId} />
    </>
  );
}
