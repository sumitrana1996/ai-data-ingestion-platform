'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { describeTest, isFinished, type TestJob } from '@/lib/test-result';
import { canCancel, canRetry, describeJob } from '@/lib/source-management';
import { type Me, can } from '@/lib/permissions';
import { SourceRow, type ManagedSource } from './source-row';
import { Wizard } from './sources-wizard';
import { PageFade } from './fx';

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
  const sourcesRef = useRef<Source[]>([]);

  const refresh = useCallback(async () => {
    try {
      const q = `?project_id=${projectId}`;
      const [s, d, j] = await Promise.all([
        api<{ data: Source[] }>(`/v1/sources${q}`),
        api<{ data: Doc[] }>(`/v1/documents${q}&limit=100`),
        api<{ data: Job[] }>(`/v1/jobs${q}&limit=10`),
      ]);
      setSources(s.data);
      sourcesRef.current = s.data;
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

  /** Runs an action, then reloads. Returns the sources that did not exist before it ran, or null when it failed. */
  async function runTracked(fn: () => Promise<unknown>): Promise<Source[] | null> {
    const before = new Set(sourcesRef.current.map((x) => x.id));
    setBusy(true);
    setMessage('');
    try {
      await fn();
      await refresh();
      return sourcesRef.current.filter((x) => !before.has(x.id));
    } catch (e) {
      setMessage((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function run(fn: () => Promise<unknown>) {
    await runTracked(fn);
  }

  const createUploadSource = () =>
    run(async () => {
      const s = await post<Source>('/v1/sources', { type: 'upload', project_id: projectId, name });
      setName('');
      setUploadTo(s.id);
    });

  const upload = async (files: FileList | null): Promise<boolean> => {
    if (!files?.length || !uploadTo) return false;
    const form = new FormData();
    for (const f of Array.from(files)) form.append('files', f);
    return runTracked(async () => {
      await api(`/v1/sources/${uploadTo}/files`, { method: 'POST', body: form });
      if (fileInput.current) fileInput.current.value = '';
    }).then((r) => r !== null);
  };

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
    <div className="sw">
    <PageFade>
      {message && <p className="bad" role="alert">{message}</p>}
      <div className="sw-layout">
        {canWrite && (
          <Wizard
            projectId={projectId}
            busy={busy}
            runTracked={runTracked}
            sources={sources}
            jobs={jobs}
            onSync={(id) => void syncNow(id)}
            uploadPanel={(done) =>
              uploadSources.length === 0 ? (
                <div className="row">
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name your first upload source" aria-label="Upload source name" />
                  <button className="primary" disabled={busy || !name.trim()} onClick={createUploadSource}>Create</button>
                </div>
              ) : (
                <div className="row">
                  <select value={uploadTo} onChange={(e) => setUploadTo(e.target.value)} aria-label="Upload source">
                    {uploadSources.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                  <input ref={fileInput} type="file" multiple accept=".txt,.md,.html,.htm,.pdf,.docx" disabled={busy} onChange={(e) => void upload(e.target.files).then((ok) => ok && done(uploadTo))} />
                  <span className="muted">txt, md, html, pdf, docx</span>
                  <button
                    className="link bad"
                    disabled={busy || !uploadTo}
                    onClick={() => confirm('Delete this upload source and all its files and documents? This cannot be undone.') && void run(async () => { await api(`/v1/sources/${uploadTo}`, { method: 'DELETE' }); setUploadTo(''); })}
                  >
                    Delete source
                  </button>
                </div>
              )
            }
          />
        )}

      <div className="sw-side">
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Connected sources</h3>
        {sources.length === 0 && <p className="muted">Nothing connected yet. Pick a source on the left to start.</p>}
        <table>
          <tbody>
            {sources.map((s) => (
              s.type === 'upload' ? (
                <tr key={s.id}>
                  <td>{s.name}<div className="muted">upload · {docs.filter((d) => d.source_id === s.id).length} documents</div></td>
                  <td><span className={`badge ${s.status === 'ACTIVE' ? 'ok' : 'bad'}`}>{s.status === 'ACTIVE' ? 'Ready' : s.status}</span></td>
                  <td />
                </tr>
              ) : canWrite ? (
                <SourceRow key={s.id} source={s} busy={busy} run={run} onSync={() => void syncNow(s.id)} onTest={() => void testSource(s.id)} testResult={tests[s.id]} />
              ) : (
                <tr key={s.id}>
                  <td>{s.name}<div className="muted">{s.type}</div></td>
                  <td>
                    <span className={`badge ${s.status === 'ACTIVE' ? 'ok' : 'bad'}`}>{s.status === 'ACTIVE' ? 'Healthy' : s.status}</span>
                    {s.status_reason && <div className="muted">{s.status_reason}</div>}
                  </td>
                  <td />
                </tr>
              )
            ))}
          </tbody>
        </table>
      </div>
      </div>
      </div>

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
    </PageFade>
    </div>
  );
}
