import { describe, expect, it } from 'vitest';
import { describePick, filterChoices, isPickable, toggle } from './resource-picker';

describe('resource picker', () => {
  it('knows which connectors can list their contents', () => {
    expect(['google_drive', 'github', 'slack'].every(isPickable)).toBe(true);
    expect(isPickable('notion')).toBe(false);
  });
  it('toggles and filters', () => {
    expect(toggle(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggle(['a', 'b'], 'a')).toEqual(['b']);
    const all = [{ id: '1', name: 'acme/api' }, { id: '2', name: 'acme/web' }];
    expect(filterChoices(all, ' WEB ')).toEqual([all[1]]);
    expect(filterChoices(all, '')).toEqual(all);
  });
  it('says plainly what will be indexed', () => {
    expect(describePick('google_drive', [])).toBe('Your whole Drive');
    expect(describePick('google_drive', ['f1'], 'Handbook')).toContain('Handbook');
    expect(describePick('github', [])).toBe('Every repository this account can read');
    expect(describePick('github', ['a/b'])).toBe('1 repository only');
    expect(describePick('slack', ['C1', 'C2'])).toBe('2 channels only');
  });
});
