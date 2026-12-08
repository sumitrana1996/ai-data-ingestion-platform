import type { Role } from '../generated/prisma/client.js';
import type { Scope } from './scopes.js';

/**
 * Who is calling. Built only by the auth guard from verified credentials;
 * tenant IDs in request bodies are never trusted on their own.
 */
export type Principal =
  | {
      kind: 'user';
      userId: string;
      organizationId: string;
      role: Role;
      scopes: readonly Scope[];
    }
  | {
      kind: 'api_key';
      apiKeyId: string;
      organizationId: string;
      /** API keys are bound to exactly one project. */
      projectId: string;
      scopes: readonly Scope[];
    };

export function actorOf(p: Principal): string {
  return p.kind === 'user' ? `user:${p.userId}` : `api_key:${p.apiKeyId}`;
}
