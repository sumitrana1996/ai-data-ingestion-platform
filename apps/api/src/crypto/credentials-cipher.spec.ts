import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../config.js';
import { CredentialsCipher } from './credentials-cipher.js';

const cipherWith = (key = randomBytes(32).toString('base64')) =>
  new CredentialsCipher({ CREDENTIALS_ENCRYPTION_KEY: key } as AppConfig);

describe('CredentialsCipher', () => {
  it('round-trips a secret', () => {
    const cipher = cipherWith();
    const secret = JSON.stringify({ access_key_id: 'AKIA', secret_access_key: 'p@ss wörd' });
    expect(cipher.decrypt(cipher.encrypt(secret))).toBe(secret);
  });

  it('produces the versioned format and never contains the plaintext', () => {
    const payload = cipherWith().encrypt('super-secret');
    expect(payload).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(payload).not.toContain('super-secret');
  });

  it('uses a fresh IV each time, so equal secrets encrypt differently', () => {
    const cipher = cipherWith();
    expect(cipher.encrypt('same')).not.toBe(cipher.encrypt('same'));
  });

  it('rejects tampered ciphertext', () => {
    const cipher = cipherWith();
    const [v, iv, tag, data] = cipher.encrypt('secret').split('.');
    const flipped = Buffer.from(data!, 'base64url');
    flipped[0] = flipped[0]! ^ 0xff;
    expect(() => cipher.decrypt([v, iv, tag, flipped.toString('base64url')].join('.'))).toThrow();
  });

  it('rejects ciphertext made with another key', () => {
    expect(() => cipherWith().decrypt(cipherWith().encrypt('secret'))).toThrow();
  });

  it('rejects unknown formats', () => {
    expect(() => cipherWith().decrypt('v2.a.b.c')).toThrow('Unsupported ciphertext format');
    expect(() => cipherWith().decrypt('not-a-payload')).toThrow('Unsupported ciphertext format');
  });
});
