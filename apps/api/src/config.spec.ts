import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig(valid);
    expect(config).toMatchObject({ NODE_ENV: 'development', API_PORT: 3000, CLERK_AUTHORIZED_PARTIES: [] });
  });

  it('parses the port and the comma-separated authorized parties', () => {
    const config = loadConfig({ ...valid, API_PORT: '8080', CLERK_AUTHORIZED_PARTIES: 'https://a.com, https://b.com,' });
    expect(config.API_PORT).toBe(8080);
    expect(config.CLERK_AUTHORIZED_PARTIES).toEqual(['https://a.com', 'https://b.com']);
  });

  it('treats empty OAuth settings as unset and trims the redirect address', () => {
    expect(loadConfig({ ...valid, OAUTH_REDIRECT_BASE_URL: '', GOOGLE_OAUTH_CLIENT_ID: '' })).toMatchObject({ OAUTH_REDIRECT_BASE_URL: undefined, GOOGLE_OAUTH_CLIENT_ID: undefined });
    expect(loadConfig({ ...valid, OAUTH_REDIRECT_BASE_URL: 'https://app.example.com//' }).OAUTH_REDIRECT_BASE_URL).toBe('https://app.example.com');
    expect(() => loadConfig({ ...valid, OAUTH_REDIRECT_BASE_URL: 'not a url' })).toThrow(/OAUTH_REDIRECT_BASE_URL/);
  });

  it('rejects an encryption key that is not 32 bytes', () => {
    expect(() => loadConfig({ ...valid, CREDENTIALS_ENCRYPTION_KEY: randomBytes(16).toString('base64') })).toThrow(
      /CREDENTIALS_ENCRYPTION_KEY: must be 32 bytes/,
    );
  });

  it('rejects a missing database URL', () => {
    expect(() => loadConfig({ CREDENTIALS_ENCRYPTION_KEY: valid.CREDENTIALS_ENCRYPTION_KEY })).toThrow(/DATABASE_URL/);
  });

  it('rejects the fake embedder in production and requires a key for openai', () => {
    const prod = { ...valid, NODE_ENV: 'production', CLERK_SECRET_KEY: 'sk_test_x' };
    expect(() => loadConfig({ ...prod, EMBEDDINGS_PROVIDER: 'fake' })).toThrow(/fake/);
    expect(() => loadConfig({ ...prod, EMBEDDINGS_PROVIDER: 'openai' })).toThrow(/OPENAI_API_KEY/);
  });

  it('requires a Clerk secret key in production', () => {
    expect(() => loadConfig({ ...valid, NODE_ENV: 'production', EMBEDDINGS_PROVIDER: 'openai', OPENAI_API_KEY: 'k' })).toThrow(/CLERK_SECRET_KEY is required/);
    expect(loadConfig({ ...valid, NODE_ENV: 'production', CLERK_SECRET_KEY: 'sk_test_x', EMBEDDINGS_PROVIDER: 'openai', OPENAI_API_KEY: 'k' }).NODE_ENV).toBe('production');
  });
});
