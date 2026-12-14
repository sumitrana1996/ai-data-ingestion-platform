'use client';

import { useState } from 'react';
import { post } from '@/lib/api';
import { type CommitResult, type Draft, ISSUE_LABEL, commitPayload, initialSelection, riskyCount, summarizeResults } from '@/lib/import-review';

interface SourceInput {
  name: string;
  text: string;
}

export function ImportTab({ projectId }: { projectId: string }) {
  const base = `/v1/projects/${projectId}/memory/import`;
  const [name, setName] = useState('ChatGPT memory');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<SourceInput[]>([]);
  const [tags, setTags] = useState('');
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [edits, setEdits] = useState<Record<number, { content?: string; context?: string }>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<CommitResult[] | null>(null);

  async function addFiles(list: FileList | null) {
    if (!list) return;
    const read = await Promise.all([...list].map(async (f) => ({ name: f.name.replace(/\.[^.]+$/, ''), text: await f.text() })));
    setFiles((cur) => [...cur, ...read]);
  }

  async function draft() {
    setError('');
    setBusy(true);
    try {
      const sources = [...files, ...(text.trim() ? [{ name: name.trim() || 'an export', text }] : [])];
      const res = await post<{ drafts: Draft[]; truncated: boolean }>(`${base}/drafts`, {
        sources,
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      });
      setDrafts(res.drafts);
      setTruncated(res.truncated);
      setSelected(initialSelection(res.drafts));
      setEdits({});
      setDone(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!drafts) return;
    const risky = riskyCount(drafts, selected);
    if (risky > 0 && !confirm(`${risky} of the facts you ticked were flagged (already saved, clashing or odd). Save them anyway?`)) return;
    setError('');
    setBusy(true);
    try {
      const res = await post<{ results: CommitResult[] }>(`${base}/commit`, { facts: commitPayload(drafts, selected, edits) });
      setDone(res.results);
      setDrafts(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (i: number) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <>
      {error && <p className="bad" role="alert">{error}</p>}
      {done && (
        <div className="card" role="status">
          <p className="ok">{summarizeResults(done)}</p>
          {done.filter((r) => r.status === 'error').map((r) => <p key={r.index} className="bad">Fact {r.index + 1}: {r.message}</p>)}
          <button onClick={() => { setDone(null); setText(''); setFiles([]); }}>Import more</button>
        </div>
      )}
      {!drafts && !done && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Import from other AI apps</h3>
          <p className="muted">
            Paste or upload the memory export of another AI app (text, markdown or JSON). It is read as data only, turned into short draft facts, and nothing is saved until you review and approve them.
          </p>
          <div className="row">
            <label htmlFor="imp-name">Where it is from</label>
            <input id="imp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. ChatGPT memory" />
            <label htmlFor="imp-tags">Extra tags</label>
            <input id="imp-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="e.g. profile" />
          </div>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} style={{ width: '100%', marginTop: 8 }} placeholder="Paste the export here" aria-label="Export text" />
          <div className="row" style={{ marginTop: 8 }}>
            <label className="link">Add files <input type="file" multiple accept=".txt,.md,.json,.jsonl" hidden onChange={(e) => void addFiles(e.target.files)} /></label>
            {files.map((f, i) => <span key={i} className="badge">{f.name}</span>)}
            <button className="primary" disabled={busy || (!text.trim() && files.length === 0)} onClick={() => void draft()}>{busy ? 'Drafting…' : 'Draft facts'}</button>
          </div>
        </div>
      )}
      {drafts && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Review {drafts.length} drafted facts</h3>
          <p className="muted">
            Facts that are already saved, clash with a saved fact or with another export, or look like instructions to an AI start unticked. Edit any fact or context before saving. Nothing is saved yet.
          </p>
          {truncated && <p className="warn">Only the first 300 facts are shown. Import the rest in a second pass.</p>}
          <div className="row">
            <button onClick={() => setSelected(initialSelection(drafts))}>Tick only clean facts</button>
            <button onClick={() => setSelected(new Set())}>Untick all</button>
            <button className="primary" disabled={busy || selected.size === 0} onClick={() => void save()}>{busy ? 'Saving…' : `Save ${selected.size} selected`}</button>
            <button className="link" onClick={() => setDrafts(null)}>Back</button>
          </div>
          {drafts.length === 0 ? <p className="muted">No facts found in this text.</p> : (
            <table>
              <thead><tr><th /><th>Fact</th><th>Context</th><th>Flags</th></tr></thead>
              <tbody>
                {drafts.map((d) => (
                  <tr key={d.index}>
                    <td><input type="checkbox" checked={selected.has(d.index)} onChange={() => toggle(d.index)} aria-label={`Save fact ${d.index + 1}`} /></td>
                    <td>
                      <textarea rows={2} style={{ width: '100%' }} value={edits[d.index]?.content ?? d.content} aria-label={`Fact ${d.index + 1}`}
                        onChange={(e) => setEdits((cur) => ({ ...cur, [d.index]: { ...cur[d.index], content: e.target.value } }))} />
                      {d.also_in.length > 0 && <div className="muted">Also in: {d.also_in.join(', ')}</div>}
                    </td>
                    <td>
                      <input style={{ width: '100%' }} value={edits[d.index]?.context ?? d.context} aria-label={`Context ${d.index + 1}`}
                        onChange={(e) => setEdits((cur) => ({ ...cur, [d.index]: { ...cur[d.index], context: e.target.value } }))} />
                    </td>
                    <td>
                      {d.issues.map((i, k) => (
                        <div key={k}>
                          <span className="pill warn" title={i.message}>{ISSUE_LABEL[i.type]}</span>
                          {i.refs && <span className="muted"> with {i.refs.map((r) => `#${r + 1}`).join(', ')}</span>}
                        </div>
                      ))}
                      {d.existing.map((e) => <div key={e.id} className="muted">Saved: {e.content}</div>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  );
}
