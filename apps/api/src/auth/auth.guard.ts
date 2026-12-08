import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ApiError } from '../common/errors.js';
import type { Role } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashApiKey, looksLikeApiKey } from '../api-keys/api-key-secret.js';
import { IS_PUBLIC, REQUIRED_SCOPE, USER_ONLY } from './decorators.js';
import type { Principal } from './principal.js';
import { type Scope, SCOPES, scopesForRole } from './scopes.js';
import { type SessionClaims, SessionVerifier } from './session-verifier.js';

/** last_used_at is updated at most this often per key, to avoid a write on every request. */
const LAST_USED_RESOLUTION_MS = 60_000;

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly sessions: SessionVerifier,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<Request & { principal?: Principal }>();
    const token = bearerToken(req);
    if (!token) throw ApiError.unauthorized();

    const principal = looksLikeApiKey(token)
      ? await this.fromApiKey(token)
      : await this.fromSession(token);
    if (!principal) throw ApiError.unauthorized();

    if (this.reflector.getAllAndOverride<boolean>(USER_ONLY, targets) && principal.kind !== 'user') {
      throw ApiError.forbidden('This action requires a dashboard user, not an API key');
    }
    const scope = this.reflector.getAllAndOverride<Scope | undefined>(REQUIRED_SCOPE, targets);
    if (scope && !principal.scopes.includes(scope)) {
      throw ApiError.forbidden(`Missing required scope: ${scope}`);
    }

    req.principal = principal;
    return true;
  }

  private async fromApiKey(token: string): Promise<Principal | null> {
    const key = await this.prisma.apiKey.findUnique({ where: { keyHash: hashApiKey(token) } });
    if (!key || key.revokedAt) return null;
    if (key.expiresAt && key.expiresAt <= new Date()) return null;

    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
      this.prisma.apiKey
        .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
        .catch((err: unknown) => this.logger.warn({ msg: 'last_used_at update failed', err }));
    }
    return {
      kind: 'api_key',
      apiKeyId: key.id,
      organizationId: key.organizationId,
      projectId: key.projectId,
      scopes: key.scopes.filter((s): s is Scope => (SCOPES as readonly string[]).includes(s)),
    };
  }

  private async fromSession(token: string): Promise<Principal | null> {
    const claims = await this.sessions.verify(token);
    if (!claims) return null;
    const { organizationId, userId, role } = await this.syncIdentity(claims);
    return { kind: 'user', userId, organizationId, role, scopes: scopesForRole(role) };
  }

  /**
   * Clerk is the source of truth for users, organizations and roles. Mirror them
   * locally on each request so foreign keys and tenant scoping work in Postgres.
   */
  private async syncIdentity(claims: SessionClaims) {
    const role = mapClerkRole(claims.orgRole);
    return this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.upsert({
        where: { clerkOrgId: claims.clerkOrgId },
        update: {},
        create: {
          clerkOrgId: claims.clerkOrgId,
          name: claims.orgSlug ?? claims.clerkOrgId,
          slug: claims.orgSlug ?? claims.clerkOrgId.toLowerCase(),
        },
      });
      const user = await tx.user.upsert({
        where: { clerkUserId: claims.clerkUserId },
        update: {},
        create: { clerkUserId: claims.clerkUserId },
      });
      await tx.membership.upsert({
        where: { organizationId_userId: { organizationId: org.id, userId: user.id } },
        update: { role },
        create: { organizationId: org.id, userId: user.id, role },
      });
      return { organizationId: org.id, userId: user.id, role };
    });
  }
}

function bearerToken(req: Request): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value.trim() : null;
}

export function mapClerkRole(role: string | undefined): Role {
  const key = role?.replace(/^org:/, '');
  if (key === 'owner') return 'OWNER';
  if (key === 'admin') return 'ADMIN';
  return 'MEMBER';
}
