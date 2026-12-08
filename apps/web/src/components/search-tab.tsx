'use client';

import { useState } from 'react';
import { post } from '@/lib/api';

interface Result {
  chunk_id: string;
  content: string;
  score: number;
  heading_path: string[];
  source: { title: string | null; page: number | null; external_id: string };
}

export function SearchTab({ projectId }: { projectId: string }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Result[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await post<{ results: Result[] }>('/v1/search', { query, project_id: projectId, top_k: 8 });
      setResults(res.results);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="row card" onSubmit={submit}>
        <input style={{ flex: 1 }} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Ask a question about your documents" />
        <button className="primary" disabled={busy || !query.trim()}>Search</button>
      </form>
      {error && <p className="bad" role="alert">{error}</p>}
      {results && (
        <div className="card">
          {results.length === 0 && <p className="muted">No matching passages.</p>}
          {results.map((r) => (
            <div className="result" key={r.chunk_id}>
              <strong>{r.source.title ?? r.source.external_id}</strong>
              <span className="muted">
                {r.heading_path.length > 0 && ` · ${r.heading_path.join(' › ')}`}
                {r.source.page !== null && ` · page ${r.source.page}`}
              </span>
              <p>{r.content}</p>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
