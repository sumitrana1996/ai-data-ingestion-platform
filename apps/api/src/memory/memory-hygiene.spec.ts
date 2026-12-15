import { describe, expect, it } from 'vitest';
import { classifyPair, findPairs, findStale, pairKey, type HygieneFact } from './memory-hygiene.js';

const fact = (id: string, content: string, daysOld = 1): HygieneFact => ({
  id,
  content,
  tags: [],
  createdAt: new Date(Date.UTC(2026, 11, 15) - daysOld * 86_400_000),
});

describe('classifyPair', () => {
  it('flags near-identical wording as a duplicate', () => {
    expect(classifyPair('Staging runs on the Mumbai server.', 'Staging runs on Mumbai server')?.kind).toBe('duplicate');
  });
  it('flags a changed number as a conflict', () => {
    expect(classifyPair('Staging runs on port 8080.', 'Staging runs on port 9090.')?.kind).toBe('conflict');
  });
  it('flags a negation flip as a conflict', () => {
    expect(classifyPair('The nightly backup is enabled for staging.', 'The nightly backup is not enabled for staging.')?.kind).toBe('conflict');
  });
  it('uses vector distance when words differ', () => {
    expect(classifyPair('We deploy with Fly.', 'Production hosting is on Render.', 0.2)?.kind).toBe('conflict');
    expect(classifyPair('We deploy with Fly.', 'Production hosting is on Render.', 0.7)).toBeNull();
  });
  it('ignores unrelated facts', () => {
    expect(classifyPair('The owner prefers dark mode.', 'Invoices are sent on the first of the month.')).toBeNull();
  });
});

describe('findPairs', () => {
  it('lists conflicts before duplicates and skips dismissed pairs', () => {
    const facts = [
      fact('1', 'Staging runs on port 8080.'),
      fact('2', 'Staging runs on port 8080 '),
      fact('3', 'Staging runs on port 9090.'),
    ];
    const all = findPairs(facts, new Map(), new Set());
    expect(all.map((p) => p.kind)).toEqual(['conflict', 'conflict', 'duplicate']);
    const rest = findPairs(facts, new Map(), new Set([pairKey('1', '3'), pairKey('2', '3')]));
    expect(rest.map((p) => p.kind)).toEqual(['duplicate']);
  });
});

describe('findStale', () => {
  it('returns facts older than the cutoff, oldest first', () => {
    const now = new Date(Date.UTC(2026, 11, 15));
    const stale = findStale([fact('a', 'x', 10), fact('b', 'y', 400), fact('c', 'z', 200)], now, 180);
    expect(stale.map((f) => f.id)).toEqual(['b', 'c']);
  });
});
