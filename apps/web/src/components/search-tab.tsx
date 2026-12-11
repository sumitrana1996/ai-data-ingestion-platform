'use client';

import { useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import {
  buildSearchRequest, citationLabel, curlSnippet, formatScore, highlightParts, resultsAsJson, type SearchResult,
} from '@/lib/search-playground';

const API_HOST = 'https://YOUR_API_HOST';

interface SourceOption {
  id: string;
  name: string;
  type: string;
}

export function SearchTab({ projectId }: { projectId: string }) {
  const [query, setQuery] = useState('');
  const [topK, setTopK] = useState(8);
  const [sources, setSources] = useState<SourceOption[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [asked, setAsked] = useState('');
  const [ms, setMs] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showApi, setShowApi] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    api<{ data: SourceOption[] }>(`/v1/sources?project_id=${projectId}`).then((r) => setSources(r.data), () => undefined);
  }, [projectId]);

  const request = buildSearchRequest(projectId, { query, topK, sourceIds: chosen });
  const names = Object.fromEntries(sources.map((s) => [s.id, s.name]));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const started = performance.now();
    try {
      const res = await post<{ results: SearchResult[] }>('/v1/search', request);
      setMs(Math.round(performance.now() - started));
      setResults(res.results);
      setAsked(request.query);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      setError('Could not copy to the clipboard');
    }
  }

  const toggle = (id: string) => setChosen((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  return (
    <>
      <form className="card" onSubmit={submit}>
        <div className="row">
          <input style={{ flex: 1 }} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Ask a question about your documents" aria-label="Search query" />
          <label className="muted" htmlFor="topk">Results</label>
          <select id="topk" value={topK} onChange={(e) => setTopK(Number(e.target.value))}>
            {[3, 5, 8, 12, 20].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <button className="primary" disabled={busy || !query.trim()}>Search</button>
        </div>
        {sources.length > 1 && (
          <div className="row" style={{ marginTop: 8 }} role="group" aria-label="Limit to sources">
            <span className="muted">Only search in:</span>
            {sources.map((s) => (
              <label key={s.id}>
                <input type="checkbox" checked={chosen.includes(s.id)} onChange={() => toggle(s.id)} /> {s.name} <span className="muted">({s.type})</span>
              </label>
            ))}
            {chosen.length === 0 && <span className="muted">all sources</span>}
          </div>
        )}
      </form>
      {error && <p className="bad" role="alert">{error}</p>}
      {results && (
        <div className="card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="muted" role="status">{results.length} passage{results.length === 1 ? '' : 's'}{ms !== null && ` in ${ms} ms`}</span>
            <span>
              <button className="link" onClick={() => setShowApi(!showApi)}>{showApi ? 'Hide' : 'Show'} API request</button>
              {results.length > 0 && <>{' · '}<button className="link" onClick={() => void copy('json', resultsAsJson(results))}>{copied === 'json' ? 'Copied' : 'Copy results as JSON'}</button></>}
            </span>
          </div>
          {showApi && (
            <div style={{ marginTop: 8 }}>
              <pre style={{ overflowX: 'auto' }}>{curlSnippet(API_HOST, request)}</pre>
              <button className="link" onClick={() => void copy('curl', curlSnippet(API_HOST, request))}>{copied === 'curl' ? 'Copied' : 'Copy'}</button>
              <span className="muted"> Create a key under API keys and use it in place of YOUR_API_KEY.</span>
            </div>
          )}
          {results.length === 0 && <p className="muted">No matching passages.</p>}
          {results.map((r, i) => (
            <div className="result" key={r.chunk_id}>
              <strong>[{i + 1}]</strong> <span>{citationLabel(r, names)}</span>
              <span className="muted"> · score {formatScore(r.score)}</span>
              <p>
                {highlightParts(r.content, asked).map((part, j) => (part.match ? <mark key={j}>{part.text}</mark> : <span key={j}>{part.text}</span>))}
              </p>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
