import { Inject, Injectable } from '@nestjs/common';
import { verifyToken } from '@clerk/backend';
import { APP_CONFIG, type AppConfig } from '../config.js';

/** Verified identity from a dashboard session token. */
export interface SessionClaims {
  clerkUserId: string;
  clerkOrgId: string;
  orgSlug?: string;
  /** Clerk role key, for example "org:admin" or "admin". */
  orgRole?: string;
}

/** Swappable so tests and a future auth provider do not depend on Clerk. */
export abstract class SessionVerifier {
  /** Returns null when the token is invalid or has no active organization. */
  abstract verify(token: string): Promise<SessionClaims | null>;
}

interface ClerkClaims {
  sub?: string;
  org_id?: string;
  org_slug?: string;
  org_role?: string;
  o?: { id: string; slg?: string; rol?: string };
}

@Injectable()
export class ClerkSessionVerifier extends SessionVerifier {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  async verify(token: string): Promise<SessionClaims | null> {
    if (!this.config.CLERK_SECRET_KEY) return null;
    let claims: ClerkClaims;
    try {
      claims = (await verifyToken(token, {
        secretKey: this.config.CLERK_SECRET_KEY,
        authorizedParties: this.config.CLERK_AUTHORIZED_PARTIES.length
          ? this.config.CLERK_AUTHORIZED_PARTIES
          : undefined,
      })) as ClerkClaims;
    } catch {
      return null;
    }
    // Session token v2 nests the active organization under "o"; v1 uses org_* claims.
    const orgId = claims.o?.id ?? claims.org_id;
    if (!claims.sub || !orgId) return null;
    return {
      clerkUserId: claims.sub,
      clerkOrgId: orgId,
      orgSlug: claims.o?.slg ?? claims.org_slug,
      orgRole: claims.o?.rol ?? claims.org_role,
    };
  }
}
