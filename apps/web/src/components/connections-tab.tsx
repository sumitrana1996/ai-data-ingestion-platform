'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import {
  CONNECTORS, HEALTH_LABEL, type ConnectedSource, type Health, OAUTH_TYPES, canRemoveConnector, connectable, connectorInfo, healthCounts, healthOf, isManual,
} from '@/lib/connections';
import { mcpUrl } from '@/lib/mcp';
import { peekPending, saveIntent } from '@/lib/oauth';
import { type Me, type Tab, can } from '@/lib/permissions';
import { buildCredential, credentialFields, credentialReady, describeSchedule } from '@/lib/source-management';
import { AppSourceForm } from './app-source-form';
import { RestSourceForm } from './rest-source-form';
import { S3SourceForm } from './s3-source-form';
import { RemoveConnector } from './remove-connector';
import { EmptyState, PageLoader, Num, SpotCard } from './fx';

type View = 'accounts' | 'add' | 'manual';
type Run = (fn: () => Promise<unknown>) => Promise<void>;

/** Public base URL of the API as agents reach it (the dashboard's /api/proxy is not for external clients). */
const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://YOUR_API_HOST';
const ACTIVE_JOB = new Set(['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING']);
const PILL: Record<Health, string> = { ok: 'ok', syncing: 'run', reconnect: 'bad', paused: 'mut', disconnected: 'mut' };

function Tile({ type }: { type: string }) {
  const c = connectorInfo(type);
  return <span className="ctile" style={{ background: c.color }} aria-hidden="true">{c.letter}</span>;
}

export function ConnectionsTab({ projectId, me, onOpen }: { projectId: string; me: Me | null; onOpen: (t: Tab) => void }) {
  const canWrite = can(me, 'sources:write');
  const [view, setView] = useState<View>('accounts');
  const [sources, setSources] = useState<ConnectedSource[] | null>(null);
  const [active, setActive] = useState<ReadonlySet<string>>(new Set());
  const [providers, setProviders] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const q = `?project_id=${projectId}`;
      const [s, j] = await Promise.all([
        api<{ data: ConnectedSource[] }>(`/v1/sources${q}`),
        api<{ data: { pipeline_id: string; status: string }[] }>(`/v1/jobs${q}&limit=20`),
      ]);
      setSources(connectable(s.data));
      setActive(new Set(j.data.filter((x) => ACTIVE_JOB.has(x.status)).map((x) => x.pipeline_id)));
    } catch (e) {
      setMessage((e as Error).message);
      setSources((cur) => cur ?? []);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
    api<{ data: { source_type: string }[] }>('/v1/oauth/providers').then((r) => setProviders(r.data.map((p) => p.source_type)), () => setProviders([]));
    // Coming back from a provider's consent screen: open the form for the account that was just connected.
    const pending = peekPending(window.sessionStorage);
    if (pending) {
      setView('add');
      setSelected(pending.source_type);
    }
  }, [refresh]);

  const run: Run = async (fn) => {
    setBusy(true);
    setMessage('');
    try {
      await fn();
      await refresh();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  async function reconnect(s: ConnectedSource) {
    saveIntent(window.sessionStorage, { reconnectSourceId: s.id });
    const { authorize_url } = await post<{ authorize_url: string }>(`/v1/oauth/${s.type}/start`);
    window.location.assign(authorize_url);
  }

  if (!sources) return <PageLoader />;
  const counts = healthCounts(sources, active);
  const needReconnect = sources.filter((s) => healthOf(s, active) === 'reconnect');
  const manual = sources.filter(isManual);
  const tabs: { id: View; label: string }[] = [
    { id: 'accounts', label: `Connected accounts (${sources.length})` },
    { id: 'add', label: 'Add connector' },
    { id: 'manual', label: `Manual keys (${manual.length})` },
  ];

  return (
    <>
      {message && <p className="bad" role="alert">{message}</p>}
      <div className="subtabs" role="tablist" aria-label="Connections">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={view === t.id} className="subtab" onClick={() => setView(t.id)}>{t.label}</button>
        ))}
        {canWrite && view === 'accounts' && <button className="primary" style={{ marginLeft: 'auto' }} onClick={() => setView('add')}>+ Connect account</button>}
      </div>

      {view === 'accounts' && (
        <>
          <div className="kpis">
            <SpotCard className="kpi"><b className="ok"><Num value={counts.ok} /></b><small>Healthy</small></SpotCard>
            <SpotCard className="kpi"><b className={counts.reconnect ? 'bad' : ''}><Num value={counts.reconnect} /></b><small>Need reconnect</small></SpotCard>
            <SpotCard className="kpi"><b><Num value={counts.syncing} /></b><small>Syncing now</small></SpotCard>
            <SpotCard className="kpi"><b><Num value={counts.paused + counts.disconnected} /></b><small>Paused</small></SpotCard>
          </div>
          {canWrite && needReconnect.map((s) => (
            <div className="card banner" key={s.id} role="alert">
              <span><b>{s.name} needs you to sign in again.</b> <span className="muted">{s.status_reason ?? 'Access was revoked.'} Sync is paused and nothing was deleted.</span></span>
              <button className="primary" disabled={busy} onClick={() => void run(() => reconnect(s))}>Reconnect {connectorInfo(s.type).label}</button>
            </div>
          ))}
          {sources.length === 0 ? (
            <div className="card"><EmptyState title="Nothing connected yet">Use “Add connector” to link an account in one click.</EmptyState></div>
          ) : (
            <div className="card tw">
              <table>
                <thead><tr><th>Connector</th><th>Account</th><th>Status</th><th>Sync</th><th>MCP address</th><th /></tr></thead>
                <tbody>
                  {sources.map((s) => (
                    <AccountRow key={s.id} source={s} health={healthOf(s, active)} busy={busy} canWrite={canWrite} run={run} onReconnect={() => reconnect(s)} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {view === 'add' && (
        <>
          <div className="gallery">
            {CONNECTORS.map((c) => {
              const oauth = providers.includes(c.type);
              return (
                <button key={c.type} className="card gtile" aria-pressed={selected === c.type} disabled={!canWrite} onClick={() => (c.form === 'sources' ? onOpen('sources') : setSelected(c.type))}>
                  <span className="grow"><Tile type={c.type} />
                    <span className={`pill ${oauth ? 'run' : 'mut'}`}>{oauth ? 'Connect' : c.form === 'sources' ? (c.type === 'upload' ? 'Files' : 'Password') : 'API key'}</span>
                  </span>
                  <b>{c.label}</b>
                  <span className="muted">{c.blurb}</span>
                </button>
              );
            })}
          </div>
          {!canWrite && <p className="muted">Your role cannot add connectors.</p>}
          {canWrite && selected && connectorInfo(selected).form === 'app' && (
            <AppSourceForm key={selected} projectId={projectId} busy={busy} run={run} initialType={selected} />
          )}
          {canWrite && selected === 's3' && <S3SourceForm projectId={projectId} busy={busy} run={run} />}
          {canWrite && selected === 'rest' && <RestSourceForm projectId={projectId} busy={busy} run={run} />}
          {canWrite && !selected && <p className="muted">Pick a connector. Databases and file uploads are on the Sources &amp; documents page.</p>}
        </>
      )}

      {view === 'manual' && (
        <div className="card">
          <h3>Manual keys</h3>
          <p className="muted">Sources that use a key, token or password you pasted. Values are stored encrypted and never shown again; replace one here when it is rotated.</p>
          {manual.length === 0 ? <p className="muted">None. Every connected source signs in with its own account.</p> : (
            <table>
              <tbody>
                {manual.map((s) => <ManualRow key={s.id} source={s} busy={busy} canWrite={canWrite} run={run} />)}
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  );
}

function AccountRow({ source: s, health, busy, canWrite, run, onReconnect }: { source: ConnectedSource; health: Health; busy: boolean; canWrite: boolean; run: Run; onReconnect: () => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const url = mcpUrl(API_BASE, s.id);
  const info = connectorInfo(s.type);
  async function copy() {
    await navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <tr>
      <td><span className="grow"><Tile type={s.type} /><span><b>{s.name}</b><div className="muted">{info.label}</div></span></span></td>
      <td>{s.connection?.type === 'oauth' ? (s.connection.account ?? 'Connected account') : <span className="muted">Added with a key</span>}</td>
      <td><span className={`pill ${PILL[health]}`}>{HEALTH_LABEL[health]}</span></td>
      <td className="muted">{describeSchedule(s.pipeline?.schedule_minutes)}</td>
      <td><code className="mcpurl" title={url}>{url.replace(/^https?:\/\//, '')}</code> <button className="link" onClick={() => void copy()} aria-label={`Copy the MCP address of ${s.name}`}>{copied ? 'Copied' : 'Copy'}</button></td>
      <td>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {canWrite && (s.connection?.type === 'oauth' || (health === 'disconnected' && OAUTH_TYPES.includes(s.type))) && (
            <button className={health === 'reconnect' || health === 'disconnected' ? 'primary' : ''} disabled={busy} onClick={() => void run(onReconnect)}>
              {health === 'disconnected' ? 'Connect again' : 'Reconnect'}
            </button>
          )}
          {canWrite && canRemoveConnector(s) && <RemoveConnector source={s} busy={busy} run={run} />}
        </div>
      </td>
    </tr>
  );
}

function ManualRow({ source: s, busy, canWrite, run }: { source: ConnectedSource; busy: boolean; canWrite: boolean; run: Run }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const fields = credentialFields(s.type);
  return (
    <tr>
      <td><span className="grow"><Tile type={s.type} /><span><b>{s.name}</b><div className="muted">{connectorInfo(s.type).label}</div></span></span></td>
      <td>
        {canWrite && fields.length > 0 && <button className="link" onClick={() => setOpen(!open)}>Replace key</button>}
        {canWrite && canRemoveConnector(s) && <> {' · '} <RemoveConnector source={s} busy={busy} run={run} /></>}
        {open && (
          <div className="row" style={{ marginTop: 8 }}>
            {fields.map((f) => (
              <input key={f.key} type={f.secret ? 'password' : 'text'} value={values[f.key] ?? ''} placeholder={f.label} aria-label={`${f.label} of ${s.name}`} autoComplete="new-password" onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
            ))}
            <button
              className="primary"
              disabled={busy || !credentialReady(s.type, values)}
              onClick={() => void run(async () => { await api(`/v1/sources/${s.id}`, { method: 'PATCH', body: JSON.stringify({ credential: buildCredential(s.type, values) }) }); setOpen(false); setValues({}); })}
            >
              Save
            </button>
          </div>
        )}
      </td>
    </tr>
  );
}
