'use client';

import { useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { APP_SOURCES, OAUTH_TYPES, buildAppSource, buildOAuthSource, isReady, isReadyOAuth, oauthFields } from '@/lib/app-sources';
import { saveIntent, takePending, type PendingConnection } from '@/lib/oauth';

type Provider = { source_type: string; label: string };

export function AppSourceForm({ projectId, busy, run, initialType, bare, lockType }: { projectId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; initialType?: string; bare?: boolean; lockType?: boolean }) {
  const [typeKey, setTypeKey] = useState(APP_SOURCES.some((a) => a.type === initialType) ? initialType! : APP_SOURCES[0]!.type);
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [providers, setProviders] = useState<Provider[]>([]);
  // A finished connection waiting to be attached to a new source, and whether the user chose to paste keys instead.
  const [connection, setConnection] = useState<PendingConnection | null>(null);
  const [manual, setManual] = useState(false);
  const [error, setError] = useState('');
  const autoStarted = useRef(false);
  const app = APP_SOURCES.find((a) => a.type === typeKey)!;
  const canConnect = providers.some((p) => p.source_type === typeKey) && (OAUTH_TYPES as readonly string[]).includes(typeKey);
  const connected = connection?.source_type === typeKey ? connection : null;

  useEffect(() => {
    api<{ data: Provider[] }>('/v1/oauth/providers').then((r) => setProviders(r.data), () => setProviders([]));
    const pending = takePending(window.sessionStorage);
    if (pending) {
      setConnection(pending);
      setTypeKey(pending.source_type);
    }
  }, []);

  // Right after Connect nothing else needs typing: create the source (named after the account) and let it sync.
  useEffect(() => {
    if (!connection || autoStarted.current) return;
    const target = APP_SOURCES.find((a) => a.type === connection.source_type);
    if (!target || !oauthFields(target).every((f) => f.optional)) return;
    autoStarted.current = true;
    const label = `${target.label}${connection.account ? ` (${connection.account})` : ''}`;
    void run(async () => {
      try {
        await post('/v1/sources', buildOAuthSource(target, projectId, label, {}, connection.credential_id));
        setConnection(null);
      } catch (e) {
        autoStarted.current = false;
        setError((e as Error).message);
        throw e;
      }
    });
  }, [connection, projectId, run]);

  async function startConnect() {
    setError('');
    try {
      saveIntent(window.sessionStorage, {});
      const { authorize_url } = await post<{ authorize_url: string }>(`/v1/oauth/${typeKey}/start`);
      window.location.assign(authorize_url);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const useConnect = canConnect && !manual;
  const fields = connected ? oauthFields(app) : useConnect ? [] : app.fields;
  const shownName = name || (connected ? `${app.label}${connected.account ? ` (${connected.account})` : ''}` : '');
  const ready = shownName.trim() !== '' && (connected ? isReadyOAuth(app, values) : isReady(app, values));

  return (
    <div className={bare ? 'wiz-form' : 'card'}>
      {!bare && <h3 style={{ marginTop: 0 }}>Connect an app</h3>}
      {connected && <p className="ok" role="status">Connected. Adding your {app.label} source and starting the first sync…</p>}
      <p className="muted">{connected || useConnect ? `Sign in with your own ${app.label} account. No keys to copy; access is read-only where the provider allows it.` : app.help}</p>
      {error && <p className="bad" role="alert">{error}</p>}
      <div className="row">
        {!lockType && <select value={typeKey} onChange={(e) => { setTypeKey(e.target.value); setValues({}); setManual(false); }} aria-label="App">
          {APP_SOURCES.map((a) => (
            <option key={a.type} value={a.type}>{a.label}{providers.some((p) => p.source_type === a.type) ? ' · Connect' : ''}</option>
          ))}
        </select>}
        {useConnect && !connected ? (
          <>
            <button className="primary" disabled={busy} onClick={() => void startConnect()}>Connect {app.label}</button>
            <button className="link" onClick={() => setManual(true)}>Use a key or token instead</button>
          </>
        ) : (
          <>
            {connected && <span className="badge ok">Connected{connected.account ? ` as ${connected.account}` : ''}</span>}
            <input value={shownName} onChange={(e) => setName(e.target.value)} placeholder="Source name" aria-label="App source name" />
            {fields.map((f) =>
              f.multiline ? (
                <textarea
                  key={f.key}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  placeholder={f.placeholder}
                  aria-label={f.label}
                  rows={4}
                  spellCheck={false}
                  autoComplete="off"
                />
              ) : (
                <input
                  key={f.key}
                  type={f.secret ? 'password' : 'text'}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  placeholder={f.placeholder + (f.optional ? ' (optional)' : '')}
                  aria-label={f.label}
                  autoComplete={f.secret ? 'new-password' : 'off'}
                />
              ),
            )}
            {!connected && app.check?.(values) ? <p className="muted">{app.check(values)}</p> : null}
            <button
              className="primary"
              disabled={busy || !ready}
              onClick={() =>
                void run(async () => {
                  const body = connected ? buildOAuthSource(app, projectId, shownName, values, connected.credential_id) : buildAppSource(app, projectId, name, values);
                  await post('/v1/sources', body);
                  setName('');
                  setValues({});
                  if (connected) setConnection(null);
                })
              }
            >
              {connected ? 'Add source' : 'Connect'}
            </button>
            {canConnect && manual && <button className="link" onClick={() => setManual(false)}>Connect with {app.label} instead</button>}
          </>
        )}
      </div>
    </div>
  );
}
