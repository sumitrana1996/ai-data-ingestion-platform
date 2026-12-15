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
  'memory:read',
  'memory:write',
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

/**
 * Members ask questions and see which sources exist and how healthy they are. They cannot connect,
 * change, sync or remove sources, mint keys, or see how agents are wired up.
 */
const MEMBER_SCOPES: Scope[] = [
  'projects:read',
  'sources:read',
  'jobs:read',
  'documents:read',
  'search:query',
  'memory:read',
  'usage:read',
];

export function scopesForRole(role: Role): readonly Scope[] {
  return role === 'MEMBER' ? MEMBER_SCOPES : SCOPES;
}
