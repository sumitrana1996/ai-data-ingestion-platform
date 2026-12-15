'use client';

import { useState } from 'react';
import { api, post } from '@/lib/api';
import { RemoveConnector } from './remove-connector';
import { saveIntent } from '@/lib/oauth';
import {
  SCHEDULE_OPTIONS, buildConfig, buildCredential, configFields, configReady, configToForm, credentialFields, credentialReady, describeSchedule, scheduleValue,
} from '@/lib/source-management';

export interface ManagedSource {
  id: string;
  name: string;
  type: string;
  status: string;
  status_reason: string | null;
  config: Record<string, unknown>;
  has_credential: boolean;
  /** How the source signs in; `account` is the connected account's name for OAuth sources. */
  connection?: { type: 'oauth' | 'manual'; account: string | null } | null;
  pipeline: { id: string; schedule_minutes: number | null } | null;
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

/** One connected source with its management controls: edit, pause or resume, replace credential, delete. */
export function SourceRow({
  source, busy, run, onSync, onTest, testResult,
}: {
  source: ManagedSource;
  busy: boolean;
  run: Run;
  onSync: () => void;
  onTest: () => void;
  testResult?: { ok: boolean; text: string };
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'credential'>('view');
  const [name, setName] = useState(source.name);
  const [schedule, setSchedule] = useState(String(source.pipeline?.schedule_minutes ?? ''));
  const [settings, setSettings] = useState(() => configToForm(source.type, source.config));
  const settingFields = configFields(source.type);
  const [secret, setSecret] = useState<Record<string, string>>({});
  const patch = (body: unknown) => run(async () => { await api(`/v1/sources/${source.id}`, { method: 'PATCH', body: JSON.stringify(body) }); setMode('view'); setSecret({}); });
  const paused = source.status === 'PAUSED';
  const fields = credentialFields(source.type);

  return (
    <tr>
      <td>
        {source.name}
        <div className="muted">
          {source.type} · {describeSchedule(source.pipeline?.schedule_minutes)}
          {source.connection?.type === 'oauth' && <> · Connected{source.connection.account ? ` as ${source.connection.account}` : ''}</>}
        </div>
      </td>
      <td>
        {source.status !== 'ACTIVE' && <span className="badge bad">{source.status}</span>}
        {source.status_reason && <div className="muted">{source.status_reason}</div>}
      </td>
      <td>
        <button className="link" disabled={busy || paused} onClick={onSync}>Sync now</button>
        {' · '}
        <button className="link" onClick={onTest}>Test connection</button>
        {' · '}
        <button className="link" disabled={busy} onClick={() => void patch({ status: paused ? 'ACTIVE' : 'PAUSED' })}>{paused ? 'Resume' : 'Pause'}</button>
        {' · '}
        <button className="link" onClick={() => { setSettings(configToForm(source.type, source.config)); setName(source.name); setMode(mode === 'edit' ? 'view' : 'edit'); }}>Edit</button>
        {source.connection?.type === 'oauth' && (
          <>
            {' · '}
            <button
              className={paused ? 'primary' : 'link'}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  saveIntent(window.sessionStorage, { reconnectSourceId: source.id });
                  const { authorize_url } = await post<{ authorize_url: string }>(`/v1/oauth/${source.type}/start`);
                  window.location.assign(authorize_url);
                })
              }
            >
              Reconnect
            </button>
          </>
        )}
        {fields.length > 0 && source.connection?.type !== 'oauth' && (<>{' · '}<button className="link" onClick={() => setMode(mode === 'credential' ? 'view' : 'credential')}>Replace credentials</button></>)}
        {(source.has_credential || source.connection) && (<>{' · '}<RemoveConnector source={source} busy={busy} run={run} label="Remove connector" /></>)}
        {' · '}
        <button
          className="link bad"
          disabled={busy}
          onClick={() => confirm(`Delete ${source.name}? Its documents are removed from search. This cannot be undone.`) && void run(() => api(`/v1/sources/${source.id}`, { method: 'DELETE' }))}
        >
          Delete
        </button>
        {testResult && <div className={testResult.ok ? 'muted' : 'bad'} role="status">{testResult.text}</div>}
        {mode === 'edit' && (
          <div className="row" style={{ marginTop: 8 }}>
            <input value={name} onChange={(e) => setName(e.target.value)} aria-label={`Name of ${source.name}`} />
            <select value={schedule} onChange={(e) => setSchedule(e.target.value)} aria-label={`Schedule of ${source.name}`}>
              {SCHEDULE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        )}
        {mode === 'edit' && settingFields.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <div className="muted">Changing settings restarts incremental syncs from scratch. Documents that no longer match are removed on the next sync.</div>
            <div className="row" style={{ marginTop: 4 }}>
              {settingFields.map((f) => (
                <input
                  key={f.key}
                  value={settings[f.key] ?? ''}
                  onChange={(e) => setSettings({ ...settings, [f.key]: e.target.value })}
                  placeholder={f.kind === 'list' ? `${f.label}, comma separated` : f.label}
                  aria-label={`${f.label} of ${source.name}`}
                />
              ))}
            </div>
          </div>
        )}
        {mode === 'edit' && (
          <div style={{ marginTop: 8 }}>
            <button
              className="primary"
              disabled={busy || !name.trim() || (settingFields.length > 0 && !configReady(source.type, settings))}
              onClick={() =>
                void patch({
                  name: name.trim(),
                  schedule_minutes: scheduleValue(schedule),
                  ...(settingFields.length > 0 ? { config: buildConfig(source.type, source.config, settings) } : {}),
                })
              }
            >
              Save
            </button>
          </div>
        )}
        {mode === 'credential' && (
          <div className="row" style={{ marginTop: 8 }}>
            {fields.map((f) => (
              <input
                key={f.key}
                type={f.secret ? 'password' : 'text'}
                value={secret[f.key] ?? ''}
                onChange={(e) => setSecret({ ...secret, [f.key]: e.target.value })}
                placeholder={f.label}
                aria-label={f.label}
                autoComplete="new-password"
              />
            ))}
            <button className="primary" disabled={busy || !credentialReady(source.type, secret)} onClick={() => void patch({ credential: buildCredential(source.type, secret) })}>Save credentials</button>
            <span className="muted">Stored encrypted. The current value is never shown.</span>
          </div>
        )}
      </td>
    </tr>
  );
}
