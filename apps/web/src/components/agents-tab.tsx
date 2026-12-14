'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { brainServerName, brainUrl, claudeCodeCommand, cursorConfig } from '@/lib/memory-connect';
import { type Me, can } from '@/lib/permissions';

interface Agent {
  id: string;
  name: string;
  machine: string | null;
  key_prefix: string;
  key_revoked: boolean;
  can_write: boolean;
  can_read: boolean;
  facts_saved: number;
  last_seen_at: string | null;
}
interface LogRow {
  id: string;
  agent: string;
  tool: string;
  query: string | null;
  result_count: number;
  latency_ms: number;
  ok: boolean;
  error: string | null;
  created_at: string;
}

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://YOUR_API_HOST';

export function AgentsTab({ projectId, me }: { projectId: string; me: Me | null }) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [log, setLog] = useState<LogRow[]>([]);
  const [problems, setProblems] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [machine, setMachine] = useState('');
  const [canWrite, setCanWrite] = useState(true);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const base = `/v1/projects/${projectId}/memory`;
  const admin = can(me, 'keys:write');

  const load = useCallback(async () => {
    try {
      setAgents((await api<{ data: Agent[] }>(`${base}/agents`)).data);
      setLog((await api<{ data: LogRow[] }>(`${base}/access-log?limit=50&problems=${problems}`)).data);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [base, problems]);
  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setError('');
    try {
      const r = await post<{ name: string; key: string }>(`${base}/agents`, { name, machine: machine || undefined, can_write: canWrite });
      setCreated({ name: r.name, key: r.key });
      setName('');
      setMachine('');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function label(a: Agent) {
    const next = prompt('Which machine does this agent run on?', a.machine ?? '');
    if (next === null) return;
    try {
      await api(`${base}/agents/${a.id}`, { method: 'PATCH', body: JSON.stringify({ machine: next }) });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const url = brainUrl(API_BASE);
  return (
    <>
      {error && <p className="bad" role="alert">{error}</p>}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Agents</h3>
        <p className="muted">Each agent has its own key. An agent appears here the first time it uses memory.</p>
        {agents.length === 0 ? <p className="muted">No agents yet.</p> : (
          <table>
            <thead><tr><th>Agent</th><th>Machine</th><th>Access</th><th>Facts saved</th><th>Last seen</th><th /></tr></thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.id}>
                  <td>{a.name} <span className="muted"><code>{a.key_prefix}…</code></span>{a.key_revoked && <span className="pill bad" style={{ marginLeft: 6 }}>Key revoked</span>}</td>
                  <td>{a.machine ?? <span className="muted">not set</span>}</td>
                  <td>{a.can_write ? 'Read and write' : a.can_read ? 'Read only' : 'No memory access'}</td>
                  <td>{a.facts_saved}</td>
                  <td className="muted">{a.last_seen_at ? new Date(a.last_seen_at).toLocaleString() : 'Never'}</td>
                  <td>{admin && <button className="link" onClick={() => void label(a)}>Set machine</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {admin && (
          <>
            <h4>Add an agent</h4>
            <div className="row">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Agent name, e.g. claude-laptop" aria-label="Agent name" />
              <input value={machine} onChange={(e) => setMachine(e.target.value)} placeholder="Machine, e.g. laptop" aria-label="Machine" />
              <label><input type="checkbox" checked={canWrite} onChange={(e) => setCanWrite(e.target.checked)} /> Can save facts</label>
              <button className="primary" disabled={!name.trim()} onClick={() => void create()}>Create agent</button>
            </div>
          </>
        )}
        {created && (
          <div role="status">
            <p>Copy this key now, it will not be shown again:<br /><code>{created.key}</code></p>
            <p className="muted">Claude Code:</p>
            <pre>{claudeCodeCommand(brainServerName(created.name), url, created.key)}</pre>
            <p className="muted">Cursor (<code>~/.cursor/mcp.json</code>):</p>
            <pre>{cursorConfig(brainServerName(created.name), url, created.key)}</pre>
          </div>
        )}
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Access log</h3>
        <p className="muted">Every memory call, newest first. Saved fact text is never logged; search text is.</p>
        <label><input type="checkbox" checked={problems} onChange={(e) => setProblems(e.target.checked)} /> Failed or slow calls only</label>
        {log.length === 0 ? <p className="muted">No calls yet.</p> : (
          <table>
            <thead><tr><th>When</th><th>Agent</th><th>Tool</th><th>Search text</th><th>Results</th><th>Time</th><th>Outcome</th></tr></thead>
            <tbody>
              {log.map((r) => (
                <tr key={r.id}>
                  <td className="muted">{new Date(r.created_at).toLocaleString()}</td>
                  <td>{r.agent}</td>
                  <td><code>{r.tool}</code></td>
                  <td className="muted">{r.query ?? ''}</td>
                  <td>{r.result_count}</td>
                  <td className={r.latency_ms >= 2000 ? 'warn' : 'muted'}>{r.latency_ms} ms</td>
                  <td>{r.ok ? <span className="pill ok">OK</span> : <span className="pill bad" title={r.error ?? ''}>Failed</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
