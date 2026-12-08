import { describe, expect, it } from 'vitest';
import { isSupported, safeFilename } from './filenames.js';

describe('filenames', () => {
  it('accepts supported extensions case-insensitively', () => {
    for (const n of ['a.txt', 'a.MD', 'a.pdf', 'a.docx', 'a.html']) expect(isSupported(n)).toBe(true);
    for (const n of ['a.exe', 'noext', 'a.txt.sh']) expect(isSupported(n)).toBe(false);
  });
  it('strips directories and unsafe characters', () => {
    expect(safeFilename('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(safeFilename('C:\\x\\my file?.pdf')).not.toMatch(/[\\/?]/);
    expect(safeFilename('ok-name_1.md')).toBe('ok-name_1.md');
  });
});
