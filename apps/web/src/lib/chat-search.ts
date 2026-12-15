import type { SearchResult } from './search-playground';

export interface ChatResponse {
  request_id: string;
  mode: 'answer' | 'passages';
  answer: string | null;
  cited: number[];
  results: SearchResult[];
}

export type ChatMessage =
  | { id: number; role: 'user'; text: string }
  | { id: number; role: 'assistant'; text: string | null; mode: 'answer' | 'passages'; results: SearchResult[]; cited: number[] }
  | { id: number; role: 'error'; text: string };

/** The last few turns sent with a question so follow-ups make sense. Errors and passage-only replies are left out. */
export function historyFor(messages: ChatMessage[], max = 6): { role: 'user' | 'assistant'; content: string }[] {
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of messages) {
    if (m.role === 'user') turns.push({ role: 'user', content: m.text.slice(0, 4000) });
    else if (m.role === 'assistant' && m.text) turns.push({ role: 'assistant', content: m.text.slice(0, 4000) });
  }
  return turns.slice(-max);
}

/** Splits an answer into text and [n] citation markers so the page can render markers as buttons without raw HTML. */
export function answerParts(text: string, count: number): ({ kind: 'text'; text: string } | { kind: 'cite'; n: number })[] {
  const out: ({ kind: 'text'; text: string } | { kind: 'cite'; n: number })[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1]);
    if (n < 1 || n > count) continue;
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    out.push({ kind: 'cite', n });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** Passages shown when there is no written answer: the best few. */
export function topPassages(results: SearchResult[], n = 3): { n: number; result: SearchResult }[] {
  return results.slice(0, n).map((result, i) => ({ n: i + 1, result }));
}

export const SUGGESTIONS = ['What do my documents say about pricing?', 'Summarize the most recent notes', 'Where is the onboarding process described?'];
