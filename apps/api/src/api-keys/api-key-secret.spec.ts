import { describe, expect, it } from 'vitest';
import { generateApiKey, hashApiKey, looksLikeApiKey } from './api-key-secret.js';

describe('generateApiKey', () => {
  it('returns a prefixed key, its display prefix and its SHA-256 hash', () => {
    const { key, prefix, hash } = generateApiKey();
    expect(key).toMatch(/^sk_[A-Za-z0-9_-]{43}$/);
    expect(key.startsWith(prefix)).toBe(true);
    expect(prefix).toHaveLength(10);
    expect(hash).toBe(hashApiKey(key));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never repeats a key', () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateApiKey().key));
    expect(keys.size).toBe(200);
  });
});

describe('hashApiKey', () => {
  it('is deterministic and does not contain the key', () => {
    expect(hashApiKey('sk_abc')).toBe(hashApiKey('sk_abc'));
    expect(hashApiKey('sk_abc')).not.toBe(hashApiKey('sk_abd'));
    expect(hashApiKey('sk_abc')).not.toContain('abc');
  });
});

describe('looksLikeApiKey', () => {
  it('tells API keys apart from session tokens', () => {
    expect(looksLikeApiKey('sk_123')).toBe(true);
    expect(looksLikeApiKey('eyJhbGciOiJSUzI1NiJ9.x.y')).toBe(false);
    expect(looksLikeApiKey('')).toBe(false);
  });
});
