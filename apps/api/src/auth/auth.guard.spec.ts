import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../api-keys/api-key-secret.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AuthGuard, mapClerkRole } from './auth.guard.js';
import { IS_PUBLIC, REQUIRED_SCOPE, USER_ONLY } from './decorators.js';
import type { Principal } from './principal.js';
import type { SessionVerifier } from './session-verifier.js';

type Meta = { [IS_PUBLIC]?: boolean; [REQUIRED_SCOPE]?: string; [USER_ONLY]?: boolean };

const activeKey = {
  id: 'k1',
  organizationId: 'org1',
  projectId: 'p1',
  scopes: ['jobs:read', 'not-a-real-scope'],
  revokedAt: null,
  expiresAt: null,
  lastUsedAt: new Date(),
};

function setup(opts: { meta?: Meta; key?: unknown; session?: unknown } = {}) {
  const reflector = new Reflector();
  vi.spyOn(reflector, 'getAllAndOverride').mockImplementation((k: unknown) => opts.meta?.[k as keyof Meta]);
  const tx = {
    organization: { upsert: vi.fn().mockResolvedValue({ id: 'org-local' }) },
    user: { upsert: vi.fn().mockResolvedValue({ id: 'user-local' }) },
    membership: { upsert: vi.fn().mockResolvedValue({}) },
  };
  const prisma = {
    apiKey: {
      findUnique: vi.fn().mockResolvedValue(opts.key ?? null),
      update: vi.fn().mockResolvedValue({}),
    },
    $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const sessions = { verify: vi.fn().mockResolvedValue(opts.session ?? null) };
  const guard = new AuthGuard(reflector, prisma as unknown as PrismaService, sessions as unknown as SessionVerifier);
  return { guard, prisma, sessions, tx };
}

function context(authorization?: string) {
  const req: { header: (n: string) => string | undefined; principal?: Principal } = {
    header: (n) => (n === 'authorization' ? authorization : undefined),
  };
  const ctx = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { ctx, req };
}

describe('AuthGuard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('lets public routes through without credentials', async () => {
    const { guard } = setup({ meta: { [IS_PUBLIC]: true } });
    await expect(guard.canActivate(context().ctx)).resolves.toBe(true);
  });

  it.each([undefined, 'Basic abc', 'Bearer', 'Bearer '])('rejects authorization header %j', async (header) => {
    const { guard } = setup();
    await expect(guard.canActivate(context(header).ctx)).rejects.toMatchObject({ status: 401 });
  });

  it('looks API keys up by hash and builds a project-bound principal', async () => {
    const { guard, prisma } = setup({ key: activeKey });
    const { ctx, req } = context('Bearer sk_secret');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(prisma.apiKey.findUnique).toHaveBeenCalledWith({ where: { keyHash: hashApiKey('sk_secret') } });
    expect(req.principal).toEqual({
      kind: 'api_key',
      apiKeyId: 'k1',
      organizationId: 'org1',
      projectId: 'p1',
      scopes: ['jobs:read'], // unknown scopes stored on the key are dropped
    });
  });

  it.each([
    ['unknown', null],
    ['revoked', { ...activeKey, revokedAt: new Date() }],
    ['expired', { ...activeKey, expiresAt: new Date(Date.now() - 1000) }],
  ])('rejects %s API keys', async (_label, key) => {
    const { guard } = setup({ key });
    await expect(guard.canActivate(context('Bearer sk_x').ctx)).rejects.toMatchObject({ status: 401 });
  });

  it('records last use at most once a minute', async () => {
    const recent = setup({ key: activeKey });
    await recent.guard.canActivate(context('Bearer sk_x').ctx);
    expect(recent.prisma.apiKey.update).not.toHaveBeenCalled();

    const stale = setup({ key: { ...activeKey, lastUsedAt: new Date(Date.now() - 120_000) } });
    await stale.guard.canActivate(context('Bearer sk_x').ctx);
    expect(stale.prisma.apiKey.update).toHaveBeenCalledWith({ where: { id: 'k1' }, data: { lastUsedAt: expect.any(Date) } });
  });

  it('enforces the required scope', async () => {
    const { guard } = setup({ key: activeKey, meta: { [REQUIRED_SCOPE]: 'sources:write' } });
    await expect(guard.canActivate(context('Bearer sk_x').ctx)).rejects.toMatchObject({ status: 403 });
  });

  it('keeps API keys out of user-only routes', async () => {
    const { guard } = setup({ key: activeKey, meta: { [USER_ONLY]: true } });
    await expect(guard.canActivate(context('Bearer sk_x').ctx)).rejects.toMatchObject({ status: 403 });
  });

  it('turns a verified session into a user principal and mirrors the identity', async () => {
    const { guard, tx } = setup({
      session: { clerkUserId: 'user_1', clerkOrgId: 'org_1', orgSlug: 'acme', orgRole: 'org:member' },
      meta: { [REQUIRED_SCOPE]: 'jobs:read' },
    });
    const { ctx, req } = context('Bearer eyJ.session.token');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.principal).toMatchObject({ kind: 'user', userId: 'user-local', organizationId: 'org-local', role: 'MEMBER' });
    expect(tx.organization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { clerkOrgId: 'org_1' }, create: expect.objectContaining({ slug: 'acme' }) }),
    );
    expect(tx.membership.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { role: 'MEMBER' } }));
  });

  it('applies role scopes to session users', async () => {
    const { guard } = setup({
      session: { clerkUserId: 'u', clerkOrgId: 'o', orgRole: 'org:member' },
      meta: { [REQUIRED_SCOPE]: 'keys:write' },
    });
    await expect(guard.canActivate(context('Bearer eyJ.t').ctx)).rejects.toMatchObject({ status: 403 });
  });

  it('rejects sessions the verifier does not accept', async () => {
    const { guard } = setup({ session: null });
    await expect(guard.canActivate(context('Bearer eyJ.t').ctx)).rejects.toMatchObject({ status: 401 });
  });
});

describe('mapClerkRole', () => {
  it.each([
    ['org:admin', 'ADMIN'],
    ['admin', 'ADMIN'],
    ['org:owner', 'OWNER'],
    ['org:member', 'MEMBER'],
    ['org:custom_role', 'MEMBER'],
    [undefined, 'MEMBER'],
  ])('%s -> %s', (input, expected) => {
    expect(mapClerkRole(input)).toBe(expected);
  });
});
