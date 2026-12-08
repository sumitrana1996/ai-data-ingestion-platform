import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from './project-access.service.js';

const project = { id: 'p1', organizationId: 'org1', name: 'Docs', slug: 'docs' };
const user: Principal = { kind: 'user', userId: 'u1', organizationId: 'org1', role: 'ADMIN', scopes: [] };
const key: Principal = { kind: 'api_key', apiKeyId: 'k1', organizationId: 'org1', projectId: 'p1', scopes: [] };

function access(found: unknown = project) {
  const findFirst = vi.fn().mockResolvedValue(found);
  return { access: new ProjectAccess({ project: { findFirst } } as unknown as PrismaService), findFirst };
}

describe('ProjectAccess.get', () => {
  it('always filters by the caller organization', async () => {
    const { access: a, findFirst } = access();
    await expect(a.get(user, 'p1')).resolves.toBe(project);
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'p1', organizationId: 'org1' } });
  });

  it('reports a project outside the organization as not found', async () => {
    const { access: a } = access(null);
    await expect(a.get(user, 'other')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('stops an API key at another project without querying', async () => {
    const { access: a, findFirst } = access();
    await expect(a.get(key, 'p2')).rejects.toBeInstanceOf(ApiError);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('ProjectAccess.resolve', () => {
  it('uses the API key project when none is given', async () => {
    const { access: a, findFirst } = access();
    await a.resolve(key, undefined);
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'p1', organizationId: 'org1' } });
  });

  it('requires dashboard users to name the project', async () => {
    const { access: a } = access();
    await expect(a.resolve(user, undefined)).rejects.toMatchObject({ status: 400 });
  });
});

describe('ProjectAccess.scope', () => {
  it('narrows API keys to their project and users to their organization', () => {
    const { access: a } = access();
    expect(a.scope(key)).toEqual({ organizationId: 'org1', projectId: 'p1' });
    expect(a.scope(user)).toEqual({ organizationId: 'org1' });
  });
});
