'use client';

import { useState } from 'react';
import { post } from '@/lib/api';
import { APP_SOURCES, buildAppSource, isReady } from '@/lib/app-sources';

export function AppSourceForm({ projectId, busy, run }: { projectId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [typeKey, setTypeKey] = useState(APP_SOURCES[0]!.type);
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const app = APP_SOURCES.find((a) => a.type === typeKey)!;
  const ready = name.trim() !== '' && isReady(app, values);

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Connect an app</h3>
      <p className="muted">{app.help}</p>
      <div className="row">
        <select value={typeKey} onChange={(e) => { setTypeKey(e.target.value); setValues({}); }} aria-label="App">
          {APP_SOURCES.map((a) => (
            <option key={a.type} value={a.type}>{a.label}</option>
          ))}
        </select>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Source name" aria-label="App source name" />
        {app.fields.map((f) =>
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
        {app.check?.(values) ? <p className="muted">{app.check(values)}</p> : null}
        <button
          className="primary"
          disabled={busy || !ready}
          onClick={() => void run(async () => { await post('/v1/sources', buildAppSource(app, projectId, name, values)); setName(''); setValues({}); })}
        >
          Connect
        </button>
      </div>
    </div>
  );
}
