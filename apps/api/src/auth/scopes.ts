import type { Role } from '../generated/prisma/client.js';

/** Every permission the API checks. API keys carry a subset; users get one by role. */
export const SCOPES = [
  'projects:read',
  'projects:write',
  'keys:write',
  'sources:read',
  'sources:write',
  'pipelines:run',
  'jobs:read',
  'jobs:write',
  'documents:read',
  'documents:write',
  'search:query',
  'usage:read',
  'members:read',
  'audit:read',
] as const;

export type Scope = (typeof SCOPES)[number];

/** Default for new API keys: what an application needs to sync and search. */
export const DEFAULT_API_KEY_SCOPES: Scope[] = [
  'projects:read',
  'sources:read',
  'pipelines:run',
  'jobs:read',
  'documents:read',
  'search:query',
];

const MEMBER_SCOPES: Scope[] = [
  'projects:read',
  'sources:read',
  'pipelines:run',
  'jobs:read',
  'documents:read',
  'search:query',
  'usage:read',
];

export function scopesForRole(role: Role): readonly Scope[] {
  return role === 'MEMBER' ? MEMBER_SCOPES : SCOPES;
}
