import { describe, expect, it } from 'vitest';
import { describeLine, levelOf, percentUsed, usageRows, warnings, type Quotas } from './usage';

describe('quota lines', () => {
  it('computes a capped whole percentage and none for unlimited', () => {
    expect(percentUsed({ limit: 200, used: 50 })).toBe(25);
    expect(percentUsed({ limit: 3, used: 1 })).toBe(33);
    expect(percentUsed({ limit: 10, used: 25 })).toBe(100);
    expect(percentUsed({ limit: null, used: 999 })).toBeNull();
    expect(percentUsed({ limit: 0, used: 0 })).toBe(100);
  });

  it('warns from 80 percent and is full at the limit', () => {
    expect(levelOf({ limit: 10, used: 7 })).toBe('ok');
    expect(levelOf({ limit: 10, used: 8 })).toBe('warning');
    expect(levelOf({ limit: 10, used: 9 })).toBe('warning');
    expect(levelOf({ limit: 10, used: 10 })).toBe('full');
    expect(levelOf({ limit: 10, used: 12 })).toBe('full');
    expect(levelOf({ limit: null, used: 1_000_000 })).toBe('unlimited');
  });

  it('describes usage with thousands separators and the absence of a limit', () => {
    expect(describeLine({ limit: 50000, used: 1234 })).toBe('1,234 of 50,000');
    expect(describeLine({ limit: null, used: 7 })).toBe('7 used, no limit');
  });
});

describe('warnings', () => {
  const base: Quotas = {
    projects: { limit: 5, used: 1 },
    sources: { limit: null, used: 40 },
    documents: { limit: 100, used: 85 },
    searches_per_month: { limit: 10, used: 10 },
  };

  it('lists only lines near or at their limit, in a stable order', () => {
    expect(warnings(base)).toEqual([
      'Indexed documents: 85% used (85 of 100)',
      'Searches this month: limit reached (10 of 10)',
    ]);
  });

  it('is empty when everything is comfortable or unlimited', () => {
    expect(warnings({ ...base, documents: { limit: 100, used: 10 }, searches_per_month: { limit: null, used: 5 } })).toEqual([]);
  });
});

describe('usageRows', () => {
  it('shows the known metrics first with zero for missing ones, then any others by name', () => {
    expect(usageRows({ searches: 4, zeta_things: 2, alpha_things: 1 })).toEqual([
      { key: 'documents_indexed', label: 'Documents indexed', value: 0 },
      { key: 'chunks_indexed', label: 'Chunks indexed', value: 0 },
      { key: 'searches', label: 'Searches', value: 4 },
      { key: 'alpha_things', label: 'alpha things', value: 1 },
      { key: 'zeta_things', label: 'zeta things', value: 2 },
    ]);
  });
});
