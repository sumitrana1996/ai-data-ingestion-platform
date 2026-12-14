import { describe, expect, it } from 'vitest';
import { type Draft, commitPayload, initialSelection, riskyCount, summarizeResults } from './import-review';

const d = (index: number, over: Partial<Draft> = {}): Draft => ({
  index,
  content: `Fact number ${index} here`,
  context: 'Imported from X',
  tags: ['imported'],
  source: 'X',
  also_in: [],
  selected: true,
  issues: [],
  existing: [],
  ...over,
});

describe('import review', () => {
  const drafts = [d(0), d(1, { selected: false, issues: [{ type: 'already_saved', message: 'm' }] }), d(2)];

  it('starts with only the clean drafts ticked', () => {
    expect([...initialSelection(drafts)]).toEqual([0, 2]);
  });
  it('builds the commit payload from ticked drafts with edits applied and trimmed', () => {
    const payload = commitPayload(drafts, new Set([0, 1]), { 0: { content: '  Edited fact text here  ' } });
    expect(payload).toEqual([
      { content: 'Edited fact text here', context: 'Imported from X', tags: ['imported'] },
      { content: 'Fact number 1 here', context: 'Imported from X', tags: ['imported'] },
    ]);
  });
  it('counts ticked drafts that have issues', () => {
    expect(riskyCount(drafts, new Set([0, 1]))).toBe(1);
    expect(riskyCount(drafts, new Set([0, 2]))).toBe(0);
  });
  it('summarizes results in a sentence', () => {
    expect(summarizeResults([{ index: 0, status: 'created' }, { index: 1, status: 'duplicate' }, { index: 2, status: 'error' }])).toBe(
      'Saved 1 facts, 1 were already in the bank, 1 could not be saved.',
    );
  });
});
