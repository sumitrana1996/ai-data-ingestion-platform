import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config.js';

const verifyToken = vi.fn();
vi.mock('@clerk/backend', () => ({ verifyToken }));

const { ClerkSessionVerifier } = await import('./session-verifier.js');

const config = { CLERK_SECRET_KEY: 'sk_test_x', CLERK_AUTHORIZED_PARTIES: ['https://app.example.com'] } as AppConfig;

describe('ClerkSessionVerifier', () => {
  beforeEach(() => {
    verifyToken.mockReset();
  });

  it('reads the active organization from v2 session tokens', async () => {
    verifyToken.mockResolvedValue({ sub: 'user_1', o: { id: 'org_1', slg: 'acme', rol: 'admin' } });
    await expect(new ClerkSessionVerifier(config).verify('t')).resolves.toEqual({
      clerkUserId: 'user_1',
      clerkOrgId: 'org_1',
      orgSlug: 'acme',
      orgRole: 'admin',
    });
    expect(verifyToken).toHaveBeenCalledWith('t', {
      secretKey: 'sk_test_x',
      authorizedParties: ['https://app.example.com'],
    });
  });

  it('reads the active organization from v1 session tokens', async () => {
    verifyToken.mockResolvedValue({ sub: 'user_1', org_id: 'org_1', org_slug: 'acme', org_role: 'org:member' });
    await expect(new ClerkSessionVerifier(config).verify('t')).resolves.toMatchObject({
      clerkOrgId: 'org_1',
      orgRole: 'org:member',
    });
  });

  it('rejects sessions without an active organization', async () => {
    verifyToken.mockResolvedValue({ sub: 'user_1' });
    await expect(new ClerkSessionVerifier(config).verify('t')).resolves.toBeNull();
  });

  it('rejects tokens Clerk cannot verify', async () => {
    verifyToken.mockImplementation(async () => {
      throw new Error('expired');
    });
    await expect(new ClerkSessionVerifier(config).verify('t')).resolves.toBeNull();
  });

  it('rejects everything when Clerk is not configured', async () => {
    await expect(new ClerkSessionVerifier({ ...config, CLERK_SECRET_KEY: undefined }).verify('t')).resolves.toBeNull();
    expect(verifyToken).not.toHaveBeenCalled();
  });
});
