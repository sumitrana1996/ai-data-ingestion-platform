import { describe, expect, it } from 'vitest';
import { slugify } from './slugify.js';

describe('slugify', () => {
  it.each([
    ['HR Docs (2026)', 'hr-docs-2026'],
    ['  Leading and trailing  ', 'leading-and-trailing'],
    ['Café Menüs', 'cafe-menus'],
    ['a---b', 'a-b'],
    ['!!!', 'project'],
    ['', 'project'],
  ])('%s -> %s', (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  it('caps length at 60 without a trailing hyphen', () => {
    const slug = slugify(`${'a'.repeat(59)} b`);
    expect(slug.length).toBeLessThanOrEqual(60);
    expect(slug.endsWith('-')).toBe(false);
  });
});
