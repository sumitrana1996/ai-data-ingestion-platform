import { describe, expect, it } from 'vitest';
import { buildAnswerPrompt, citedNumbers } from './answer.js';
import type { SearchHit } from './search.service.js';

const hit = (n: number, extra: Partial<SearchHit['source']> = {}): SearchHit => ({
  chunk_id: `c${n}`,
  content: `text ${n}`,
  score: 1,
  heading_path: n === 1 ? ['Refunds'] : [],
  source: { document_id: `d${n}`, title: `Doc ${n}`, page: n === 1 ? 3 : null, source_id: 's', source_type: 's3', external_id: `k${n}`, ...extra },
});

describe('answer prompt', () => {
  it('numbers passages, includes history and the question', () => {
    const p = buildAnswerPrompt('How long?', [hit(1), hit(2)], [{ role: 'user', content: 'refunds?' }]);
    expect(p).toContain('[1] Doc 1 > Refunds (page 3)\ntext 1');
    expect(p).toContain('[2] Doc 2\ntext 2');
    expect(p).toContain('user: refunds?');
    expect(p.endsWith('Question: How long?')).toBe(true);
  });
  it('falls back to the external id when there is no title', () => {
    expect(buildAnswerPrompt('q', [hit(2, { title: null })])).toContain('[1] k2');
  });
});

describe('citedNumbers', () => {
  it('returns unique in-range numbers in order', () => {
    expect(citedNumbers('A [2] and B [1][2], bogus [9] and [0].', 3)).toEqual([2, 1]);
  });
  it('is empty without citations', () => {
    expect(citedNumbers('no cites', 3)).toEqual([]);
  });
});
