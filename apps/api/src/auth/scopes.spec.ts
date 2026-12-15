import { describe, expect, it } from 'vitest';
import { DEFAULT_API_KEY_SCOPES, SCOPES, scopesForRole } from './scopes.js';

describe('scopesForRole', () => {
  it('gives owners and admins every scope', () => {
    expect(scopesForRole('OWNER')).toEqual(SCOPES);
    expect(scopesForRole('ADMIN')).toEqual(SCOPES);
  });

  it('gives members read and search, but no sync, write or key management', () => {
    const member = scopesForRole('MEMBER');
    expect(member).toContain('sources:read');
    expect(member).toContain('search:query');
    for (const scope of ['projects:write', 'keys:write', 'pipelines:run', 'sources:write', 'jobs:write', 'documents:write'] as const) {
      expect(member).not.toContain(scope);
    }
  });
});

describe('DEFAULT_API_KEY_SCOPES', () => {
  it('are all known scopes and exclude key management and writes', () => {
    for (const scope of DEFAULT_API_KEY_SCOPES) expect(SCOPES).toContain(scope);
    expect(DEFAULT_API_KEY_SCOPES).not.toContain('keys:write');
    expect(DEFAULT_API_KEY_SCOPES).not.toContain('sources:write');
  });
});
