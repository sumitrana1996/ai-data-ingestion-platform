'use client';

import { useEffect, useRef, useState } from 'react';
import { post } from '@/lib/api';
import { answerParts, historyFor, SUGGESTIONS, topPassages, type ChatMessage, type ChatResponse } from '@/lib/chat-search';
import { citationLabel, highlightParts, type SearchResult } from '@/lib/search-playground';
import PromptBar from './react-bits/PromptBar';
import ThoughtLine from './react-bits/ThoughtLine';
import './search-chat.css';

export function SearchTab({ projectId }: { projectId: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const next = useRef(1);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    end.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'end' });
  }, [messages, busy]);

  async function ask(text: string) {
    const q = text.trim();
    if (!q || busy) return;
    const history = historyFor(messages);
    setMessages((cur) => [...cur, { id: next.current++, role: 'user', text: q }]);
    setBusy(true);
    try {
      const res = await post<ChatResponse>('/v1/search/chat', { query: q, project_id: projectId, history });
      setMessages((cur) => [...cur, { id: next.current++, role: 'assistant', text: res.answer, mode: res.mode, results: res.results, cited: res.cited }]);
    } catch (err) {
      setMessages((cur) => [...cur, { id: next.current++, role: 'error', text: (err as Error).message }]);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (key: string) => setOpen((cur) => (cur === key ? null : key));

  return (
    <div className="chat">
      <div className="chat-log" role="log" aria-live="polite" aria-label="Conversation">
        {messages.length === 0 && !busy && (
          <div className="chat-empty">
            <div className="empty-mark" aria-hidden="true" />
            <h2>Ask your data anything</h2>
            <p className="muted">Questions search everything you have ingested in this project. No need to pick a source.</p>
            <div className="chat-suggest">
              {SUGGESTIONS.map((s) => <button key={s} type="button" onClick={() => void ask(s)}>{s}</button>)}
            </div>
          </div>
        )}
        {messages.map((m) => {
          if (m.role === 'user') return <div key={m.id} className="chat-row me"><div className="bubble user">{m.text}</div></div>;
          if (m.role === 'error') return <div key={m.id} className="chat-row"><div className="bubble bad" role="alert">{m.text}</div></div>;
          const question = [...messages].reverse().find((x) => x.role === 'user' && x.id < m.id);
          const q = question && question.role === 'user' ? question.text : '';
          return (
            <div key={m.id} className="chat-row">
              <div className="bubble ai">
                {m.results.length === 0 ? (
                  <p>I could not find anything about that in your data yet. Try different words, or add more sources.</p>
                ) : m.text ? (
                  <p>{answerParts(m.text, m.results.length).map((p, i) => p.kind === 'text'
                    ? <span key={i}>{p.text}</span>
                    : <button key={i} type="button" className="cite" aria-label={`Show source ${p.n}`} onClick={() => toggle(`${m.id}:${p.n}`)}>{p.n}</button>)}</p>
                ) : (
                  <>
                    <p className="muted">No written answer is configured on this server, so here are the best matching passages.</p>
                    {topPassages(m.results).map(({ n, result }) => <Passage key={n} n={n} result={result} query={q} />)}
                  </>
                )}
                {m.text && m.results.length > 0 && (
                  <div className="chips" aria-label="Sources">
                    {(m.cited.length ? m.cited : m.results.map((_, i) => i + 1).slice(0, 3)).map((n) => {
                      const r = m.results[n - 1];
                      if (!r) return null;
                      const key = `${m.id}:${n}`;
                      return <button key={n} type="button" className="chip" aria-expanded={open === key} onClick={() => toggle(key)}>[{n}] {r.source.title ?? r.source.external_id}</button>;
                    })}
                  </div>
                )}
                {m.results.map((r, i) => open === `${m.id}:${i + 1}` && m.text ? <Passage key={r.chunk_id} n={i + 1} result={r} query={q} /> : null)}
              </div>
            </div>
          );
        })}
        {busy && <div className="chat-row"><div className="bubble ai" role="status"><ThoughtLine label="Searching your documents…" fontSize={14} collapsible={false} showTimer={false} steps={['Reading your question', 'Searching every source in this project', 'Ranking the best passages']} /></div></div>}
        <div ref={end} />
      </div>
      <div className="chat-input">
        <PromptBar
          placeholder="Ask a question about your documents"
          sources={[]} commands={[]} models={[]} efforts={[]}
          busy={busy}
          onSend={(text) => void ask(text)}
          width={820}
          background="var(--card)" color="var(--fg)" menuBackground="var(--card)" sparkColor="var(--accent)"
        />
      </div>
    </div>
  );
}

function Passage({ n, result, query }: { n: number; result: SearchResult; query: string }) {
  return (
    <div className="passage">
      <strong>[{n}]</strong> <span className="muted">{citationLabel(result, {})}</span>
      <p>{highlightParts(result.content, query).map((part, j) => (part.match ? <mark key={j}>{part.text}</mark> : <span key={j}>{part.text}</span>))}</p>
    </div>
  );
}
