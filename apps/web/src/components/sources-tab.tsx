'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { describeTest, isFinished, type TestJob } from '@/lib/test-result';
import { canCancel, canRetry, describeJob } from '@/lib/source-management';
import { type Me, can } from '@/lib/permissions';
import { AppSourceForm } from './app-source-form';
import { S3SourceForm } from './s3-source-form';
import { SourceRow, type ManagedSource } from './source-row';
import { RestSourceForm } from './rest-source-form';

type Source = ManagedSource;
interface Doc {
  id: string;
  source_id: string;
  external_id: string;
  title: string | null;
  updated_at: string;
}
interface Job {
  id: string;
  trigger: string;
  pipeline_id: string;
  status: string;
  counters: Record<string, number>;
  error: { code?: string; message?: string } | null;
  created_at: string;
}

const ACTIVE = new Set(['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING']);

export function SourcesTab({ projectId, me }: { projectId: string; me: Me | null }) {
  const canWrite = can(me, 'sources:write');
  const canWriteDocs = can(me, 'documents:write');
  const canWriteJobs = can(me, 'jobs:write');
  const [sources, setSources] = useState<Source[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploadTo, setUploadTo] = useState('');

  const refresh = useCallback(async () => {
    try {
      const q = `?project_id=${projectId}`;
      const [s, d, j] = await Promise.all([
        api<{ data: Source[] }>(`/v1/sources${q}`),
        api<{ data: Doc[] }>(`/v1/documents${q}&limit=100`),
        api<{ data: Job[] }>(`/v1/jobs${q}&limit=10`),
      ]);
      setSources(s.data);
      setDocs(d.data);
      setJobs(j.data);
      setUploadTo((cur) => cur || s.data.find((x) => x.type === 'upload')?.id || '');
    } catch (e) {
      setMessage((e as Error).message);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll while something is queued or running so progress shows without a manual reload.
  const running = jobs.some((j) => ACTIVE.has(j.status));
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void refresh(), 3000);
    return () => clearInterval(t);
  }, [running, refresh]);

  async function run(fn: () => Promise<unknown>) {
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
  }

  const createUploadSource = () =>
    run(async () => {
      const s = await post<Source>('/v1/sources', { type: 'upload', project_id: projectId, name });
      setName('');
      setUploadTo(s.id);
    });

  const upload = (files: FileList | null) => {
    if (!files?.length || !uploadTo) return;
    const form = new FormData();
    for (const f of Array.from(files)) form.append('files', f);
    return run(async () => {
      await api(`/v1/sources/${uploadTo}/files`, { method: 'POST', body: form });
      if (fileInput.current) fileInput.current.value = '';
    });
  };

  const [db, setDb] = useState({ kind: 'postgres', name: '', host: '', port: '5432', database: '', table: '', id_column: 'id', text_columns: '', title_column: '', watermark_column: '', username: '', password: '' });
  const setField = (k: keyof typeof db) => (e: React.ChangeEvent<HTMLInputElement>) => setDb({ ...db, [k]: e.target.value });
  const dbReady = Object.entries(db).every(([k, v]) => k === 'title_column' || k === 'watermark_column' || v.trim());

  const connectDatabase = () =>
    run(async () => {
      await post('/v1/sources', {
        type: db.kind,
        project_id: projectId,
        name: db.name,
        config: {
          host: db.host.trim(),
          port: Number(db.port),
          database: db.database.trim(),
          table: db.table.trim(),
          id_column: db.id_column.trim(),
          text_columns: db.text_columns.split(',').map((c) => c.trim()).filter(Boolean),
          ...(db.title_column.trim() ? { title_column: db.title_column.trim() } : {}),
          ...(db.kind === 'postgres' && db.watermark_column.trim() ? { watermark_column: db.watermark_column.trim(), sync_mode: 'incremental' } : {}),
        },
        credential: { username: db.username, password: db.password },
        schedule_minutes: 1440,
      });
      setDb({ ...db, name: '', password: '' });
    });

  const syncNow = (id: string) => run(() => post(`/v1/sources/${id}/sync`));

  const [tests, setTests] = useState<Record<string, { ok: boolean; text: string }>>({});
  async function testSource(id: string) {
    setTests((t) => ({ ...t, [id]: { ok: true, text: 'Testing…' } }));
    try {
      const started = await post<{ id: string }>(`/v1/sources/${id}/test`);
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const job = await api<TestJob & { id: string }>(`/v1/jobs/${started.id}`);
        if (isFinished(job.status)) {
          setTests((t) => ({ ...t, [id]: describeTest(job) }));
          return;
        }
      }
      setTests((t) => ({ ...t, [id]: { ok: false, text: 'The test is taking too long; try again shortly' } }));
    } catch (e) {
      setTests((t) => ({ ...t, [id]: { ok: false, text: (e as Error).message } }));
    }
  }

  const uploadSources = sources.filter((s) => s.type === 'upload');
  const pipelineSource = (id: string) => sources.find((s) => s.pipeline?.id === id)?.name ?? '';
  const sourceName = (id: string) => sources.find((s) => s.id === id)?.name ?? id;

  return (
    <>
      {message && <p className="bad" role="alert">{message}</p>}
      {canWrite && (
        <>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Upload files</h3>
        {uploadSources.length === 0 ? (
          <div className="row">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name your first upload source" />
            <button className="primary" disabled={busy || !name.trim()} onClick={createUploadSource}>Create</button>
          </div>
        ) : (
          <div className="row">
            <select value={uploadTo} onChange={(e) => setUploadTo(e.target.value)} aria-label="Upload source">
              {uploadSources.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
            <input ref={fileInput} type="file" multiple accept=".txt,.md,.html,.htm,.pdf,.docx" disabled={busy} onChange={(e) => void upload(e.target.files)} />
            <span className="muted">txt, md, html, pdf, docx</span>
            <button
              className="link bad"
              disabled={busy || !uploadTo}
              onClick={() => confirm('Delete this upload source and all its files and documents? This cannot be undone.') && void run(async () => { await api(`/v1/sources/${uploadTo}`, { method: 'DELETE' }); setUploadTo(''); })}
            >
              Delete source
            </button>
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Connect a database table</h3>
        <p className="muted">Each row becomes one searchable document, refreshed daily. Use a read-only database user; the connection requires TLS.</p>
        <div className="row">
          <select
            value={db.kind}
            onChange={(e) => setDb({ ...db, kind: e.target.value, port: e.target.value === 'mysql' ? '3306' : '5432' })}
            aria-label="Database type"
          >
            <option value="postgres">PostgreSQL</option>
            <option value="mysql">MySQL / MariaDB</option>
          </select>
          <input value={db.name} onChange={setField('name')} placeholder="Source name" aria-label="Source name" />
          <input value={db.host} onChange={setField('host')} placeholder="Host" aria-label="Host" />
          <input value={db.port} onChange={setField('port')} placeholder="Port" aria-label="Port" style={{ minWidth: 70, width: 80 }} />
          <input value={db.database} onChange={setField('database')} placeholder="Database" aria-label="Database" />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input value={db.table} onChange={setField('table')} placeholder="Table" aria-label="Table" />
          <input value={db.id_column} onChange={setField('id_column')} placeholder="ID column" aria-label="ID column" />
          <input value={db.text_columns} onChange={setField('text_columns')} placeholder="Text columns, comma separated" aria-label="Text columns" />
          <input value={db.title_column} onChange={setField('title_column')} placeholder="Title column (optional)" aria-label="Title column" />
          {db.kind === 'postgres' && (
            <input value={db.watermark_column} onChange={setField('watermark_column')} placeholder="Updated-at column (optional, syncs only changes)" aria-label="Watermark column" />
          )}
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input value={db.username} onChange={setField('username')} placeholder="Username" aria-label="Username" autoComplete="off" />
          <input type="password" value={db.password} onChange={setField('password')} placeholder="Password" aria-label="Password" autoComplete="new-password" />
          <button className="primary" disabled={busy || !dbReady} onClick={connectDatabase}>Connect</button>
        </div>
      </div>

      <AppSourceForm projectId={projectId} busy={busy} run={run} />

      <S3SourceForm projectId={projectId} busy={busy} run={run} />

      <RestSourceForm projectId={projectId} busy={busy} run={run} />
        </>
      )}

      {sources.some((s) => s.type !== 'upload') && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Connected sources</h3>
          <table>
            <tbody>
              {sources.filter((s) => s.type !== 'upload').map((s) => (
                canWrite ? (
                  <SourceRow key={s.id} source={s} busy={busy} run={run} onSync={() => void syncNow(s.id)} onTest={() => void testSource(s.id)} testResult={tests[s.id]} />
                ) : (
                  <tr key={s.id}>
                    <td>{s.name}<div className="muted">{s.type}</div></td>
                    <td>{s.status !== 'ACTIVE' && <span className="badge bad">{s.status}</span>}</td>
                    <td><button className="link" disabled={busy || s.status === 'PAUSED'} onClick={() => void syncNow(s.id)}>Sync now</button></td>
                  </tr>
                )
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Recent syncs</h3>
        {jobs.filter((j) => j.trigger !== 'TEST').length === 0 ? <p className="muted">Nothing yet.</p> : (
          <table>
            <thead><tr><th>Started</th><th>Source</th><th>Status</th><th>Result</th><th /></tr></thead>
            <tbody>
              {jobs.filter((j) => j.trigger !== 'TEST').map((j) => (
                <tr key={j.id}>
                  <td>{new Date(j.created_at).toLocaleString()}</td>
                  <td className="muted">{pipelineSource(j.pipeline_id)}</td>
                  <td><span className={`badge ${j.status === 'FAILED' ? 'bad' : j.status === 'SUCCEEDED' ? 'ok' : ''}`}>{j.status}</span></td>
                  <td className={j.error ? 'bad' : 'muted'}>{describeJob(j)}</td>
                  <td>
                    {canWriteJobs && canRetry(j) && <button className="link" disabled={busy} onClick={() => void run(() => post(`/v1/jobs/${j.id}/retry`))}>Retry</button>}
                    {canWriteJobs && canCancel(j) && <button className="link" disabled={busy} onClick={() => void run(() => post(`/v1/jobs/${j.id}/cancel`))}>Cancel</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Documents ({docs.length})</h3>
        {docs.length === 0 ? <p className="muted">No documents indexed yet.</p> : (
          <table>
            <thead><tr><th>Title</th><th>Source</th><th>Updated</th><th /></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id}>
                  <td>{d.title ?? d.external_id}</td>
                  <td className="muted">{sourceName(d.source_id)}</td>
                  <td className="muted">{new Date(d.updated_at).toLocaleString()}</td>
                  <td>
                    {canWriteDocs && sources.find((s) => s.id === d.source_id)?.type === 'upload' && (
                      <button className="link" disabled={busy} onClick={() => confirm(`Delete ${d.title ?? 'this document'}?`) && void run(() => api(`/v1/documents/${d.id}`, { method: 'DELETE' }))}>
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
