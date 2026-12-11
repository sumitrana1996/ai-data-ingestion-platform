import { describe, expect, it } from 'vitest';
import { buildSearchRequest, citationLabel, curlSnippet, formatScore, highlightParts, type SearchResult } from './search-playground';

const result: SearchResult = {
  chunk_id: 'c1', content: 'x', score: 0.5, heading_path: ['Pricing', 'Plans'],
  source: { title: 'Handbook', page: 3, external_id: 'a.pdf', source_id: 's1', source_type: 's3' },
};

describe('buildSearchRequest', () => {
  it('trims, clamps top_k and only sends filters when sources are chosen', () => {
    expect(buildSearchRequest('p1', { query: ' hi ', topK: 8, sourceIds: [] })).toEqual({ query: 'hi', project_id: 'p1', top_k: 8 });
    expect(buildSearchRequest('p1', { query: 'q', topK: 99, sourceIds: ['s1'] })).toEqual({ query: 'q', project_id: 'p1', top_k: 20, filters: { source_ids: ['s1'] } });
    expect(buildSearchRequest('p1', { query: 'q', topK: 0, sourceIds: [] }).top_k).toBe(5);
    expect(buildSearchRequest('p1', { query: 'q', topK: -3, sourceIds: [] }).top_k).toBe(1);
  });
});

describe('curlSnippet', () => {
  it('uses a placeholder key and escapes single quotes', () => {
    const s = curlSnippet('https://api.example.com', { query: "what's new" });
    expect(s).toContain('Bearer YOUR_API_KEY');
    expect(s).toContain("what'\\''s new");
    expect(s).toContain('https://api.example.com/v1/search');
  });
});

describe('citationLabel', () => {
  it('lists title, heading, page and source', () => {
    expect(citationLabel(result, { s1: 'Docs bucket' })).toBe('Handbook · Pricing › Plans · page 3 · Docs bucket (s3)');
  });
  it('falls back to the external id and skips unknown parts', () => {
    expect(citationLabel({ ...result, heading_path: [], source: { title: null, page: null, external_id: 'row-9' } }, {})).toBe('row-9');
  });
});

describe('highlightParts', () => {
  it('marks query words case-insensitively and ignores short words', () => {
    expect(highlightParts('The Refund policy: refunds are fast', 'refund is')).toEqual([
      { text: 'The ', match: false }, { text: 'Refund', match: true }, { text: ' policy: ', match: false },
      { text: 'refund', match: true }, { text: 's are fast', match: false },
    ]);
  });
  it('is safe with regex characters and empty queries', () => {
    expect(highlightParts('a (b) c', '(b)')).toEqual([{ text: 'a (b) c', match: false }]);
    expect(highlightParts('cost $5.00', 'cost$ 5.00')).toEqual([{ text: 'cost', match: true }, { text: ' $5.00', match: false }]);
    expect(highlightParts('plain', '')).toEqual([{ text: 'plain', match: false }]);
  });
});

describe('formatScore', () => {
  it('shows three decimals', () => {
    expect(formatScore(0.123456)).toBe('0.123');
    expect(formatScore(Number.NaN)).toBe('–');
  });
});
