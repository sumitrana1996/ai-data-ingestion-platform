import { Injectable } from '@nestjs/common';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import type { Project } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The single place that decides whether a caller may touch a project.
 * A project in another organization is reported as not found, never forbidden,
 * so callers cannot probe for IDs that exist elsewhere.
 */
@Injectable()
export class ProjectAccess {
  constructor(private readonly prisma: PrismaService) {}

  async get(principal: Principal, projectId: string): Promise<Project> {
    if (principal.kind === 'api_key' && principal.projectId !== projectId) {
      throw ApiError.notFound('Project');
    }
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId: principal.organizationId },
    });
    if (!project) throw ApiError.notFound('Project');
    return project;
  }

  /**
   * API keys are bound to one project, so project_id may be omitted for them.
   * Dashboard users must say which project they mean.
   */
  async resolve(principal: Principal, projectId: string | undefined): Promise<Project> {
    if (projectId) return this.get(principal, projectId);
    if (principal.kind === 'api_key') return this.get(principal, principal.projectId);
    throw ApiError.badRequest('project_id is required');
  }

  /** Filter to add to queries over project-owned rows. */
  scope(principal: Principal): { organizationId: string; projectId?: string } {
    return principal.kind === 'api_key'
      ? { organizationId: principal.organizationId, projectId: principal.projectId }
      : { organizationId: principal.organizationId };
  }
}
