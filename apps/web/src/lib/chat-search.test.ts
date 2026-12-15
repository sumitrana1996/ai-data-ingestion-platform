import { describe, expect, it } from 'vitest';
import { answerParts, historyFor, topPassages, type ChatMessage } from './chat-search';
import type { SearchResult } from './search-playground';

const r = (i: number): SearchResult => ({ chunk_id: `c${i}`, content: 'x', score: 1, heading_path: [], source: { title: `D${i}`, page: null, external_id: 'k' } });

describe('historyFor', () => {
  it('keeps user and answered turns, skips errors and passage-only replies, caps the length', () => {
    const msgs: ChatMessage[] = [
      { id: 1, role: 'user', text: 'a' },
      { id: 2, role: 'assistant', text: 'A [1]', mode: 'answer', results: [], cited: [1] },
      { id: 3, role: 'user', text: 'b' },
      { id: 4, role: 'assistant', text: null, mode: 'passages', results: [], cited: [] },
      { id: 5, role: 'error', text: 'boom' },
      { id: 6, role: 'user', text: 'c' },
    ];
    expect(historyFor(msgs)).toEqual([
      { role: 'user', content: 'a' }, { role: 'assistant', content: 'A [1]' }, { role: 'user', content: 'b' }, { role: 'user', content: 'c' },
    ]);
    expect(historyFor(msgs, 2)).toHaveLength(2);
  });
});

describe('answerParts', () => {
  it('turns in-range markers into cite parts and leaves others as text', () => {
    expect(answerParts('Yes [1] and no [7].', 2)).toEqual([
      { kind: 'text', text: 'Yes ' }, { kind: 'cite', n: 1 }, { kind: 'text', text: ' and no [7].' },
    ]);
  });
  it('returns plain text when there are no markers', () => {
    expect(answerParts('hello', 3)).toEqual([{ kind: 'text', text: 'hello' }]);
  });
});

describe('topPassages', () => {
  it('numbers the first n results', () => {
    expect(topPassages([r(1), r(2), r(3), r(4)]).map((p) => p.n)).toEqual([1, 2, 3]);
  });
});
