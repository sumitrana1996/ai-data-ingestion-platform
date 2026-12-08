'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';

interface Source {
  id: string;
  name: string;
  type: string;
  status: string;
}
interface Doc {
  id: string;
  source_id: string;
  external_id: string;
  title: string | null;
  updated_at: string;
}
interface Job {
  id: string;
  status: string;
  counters: Record<string, number>;
  error: { message?: string } | null;
  created_at: string;
}

const ACTIVE = new Set(['QUEUED', 'RUNNING']);

export function SourcesTab({ projectId }: { projectId: string }) {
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
        api<{ data: Job[] }>(`/v1/jobs${q}&limit=5`),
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

  const uploadSources = sources.filter((s) => s.type === 'upload');
  const sourceName = (id: string) => sources.find((s) => s.id === id)?.name ?? id;

  return (
    <>
      {message && <p className="bad" role="alert">{message}</p>}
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
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Recent syncs</h3>
        {jobs.length === 0 ? <p className="muted">Nothing yet.</p> : (
          <table>
            <thead><tr><th>Started</th><th>Status</th><th>Result</th></tr></thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td>{new Date(j.created_at).toLocaleString()}</td>
                  <td><span className={`badge ${j.status === 'FAILED' ? 'bad' : j.status === 'SUCCEEDED' ? 'ok' : ''}`}>{j.status}</span></td>
                  <td className="muted">
                    {j.error?.message ?? `${j.counters.indexed ?? 0} indexed, ${j.counters.skipped ?? 0} unchanged, ${j.counters.failed ?? 0} failed`}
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
                    {sources.find((s) => s.id === d.source_id)?.type === 'upload' && (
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
