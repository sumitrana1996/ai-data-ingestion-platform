import { QuotaService } from '../quotas/quota.service.js';
import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { Prisma, type Project } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ObjectStorage } from '../storage/object-storage.js';
import { ProjectAccess } from './project-access.service.js';
import { slugify } from './slugify.js';

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and single hyphens')
    .max(60)
    .optional(),
});

const updateBody = createBody
  .partial()
  .refine((v) => v.name !== undefined || v.slug !== undefined, 'Send a name or a slug to change');

export function toProjectJson(p: Project) {
  return { id: p.id, name: p.name, slug: p.slug, created_at: p.createdAt.toISOString() };
}

@Controller('v1/projects')
export class ProjectsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly audit: AuditService,
    private readonly quotas: QuotaService,
    private readonly storage: ObjectStorage,
  ) {}

  @Post()
  @HttpCode(201)
  @UserOnly()
  @RequireScope('projects:write')
  async create(@CurrentPrincipal() principal: Principal, @Body() body: unknown) {
    const input = parse(createBody, body);
    await this.quotas.assert(principal.organizationId, 'projects');
    const slug = input.slug ?? slugify(input.name);
    try {
      const project = await this.prisma.$transaction(async (tx) => {
        const created = await tx.project.create({
          data: { organizationId: principal.organizationId, name: input.name, slug },
        });
        await this.audit.record(principal, 'project.create', `project:${created.id}`, { slug }, tx);
        return created;
      });
      return toProjectJson(project);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw ApiError.conflict('slug_taken', `A project with slug "${slug}" already exists`);
      }
      throw err;
    }
  }

  @Get()
  @RequireScope('projects:read')
  async list(@CurrentPrincipal() principal: Principal) {
    const projects = await this.prisma.project.findMany({
      where: principal.kind === 'api_key'
        ? { id: principal.projectId, organizationId: principal.organizationId }
        : { organizationId: principal.organizationId },
      orderBy: { createdAt: 'asc' },
    });
    return { data: projects.map(toProjectJson) };
  }

  @Get(':projectId')
  @RequireScope('projects:read')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string) {
    return toProjectJson(await this.access.get(principal, parse(uuid, projectId)));
  }

  @Patch(':projectId')
  @UserOnly()
  @RequireScope('projects:write')
  async update(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string, @Body() body: unknown) {
    const input = parse(updateBody, body);
    const project = await this.access.get(principal, parse(uuid, projectId));
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const result = await tx.project.update({
          where: { id: project.id },
          data: { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.slug !== undefined ? { slug: input.slug } : {}) },
        });
        await this.audit.record(principal, 'project.update', `project:${project.id}`, { fields: Object.keys(input) }, tx);
        return result;
      });
      return toProjectJson(updated);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw ApiError.conflict('slug_taken', `A project with slug "${input.slug}" already exists`);
      }
      throw err;
    }
  }

  /**
   * Deletes a project with its sources, documents, jobs and API keys (usage records and the audit log are
   * kept). Running jobs are cancelled first. This cannot be undone.
   */
  @Delete(':projectId')
  @HttpCode(204)
  @UserOnly()
  @RequireScope('projects:write')
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') projectId: string): Promise<void> {
    const project = await this.access.get(principal, parse(uuid, projectId));
    const sources = await this.prisma.dataSource.findMany({
      where: { projectId: project.id },
      select: { id: true, type: true, config: true, credentialId: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.ingestionJob.updateMany({
        where: {
          projectId: project.id,
          status: { in: ['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING'] },
        },
        data: { status: 'CANCELLED', finishedAt: new Date(), leaseOwner: null, leaseUntil: null },
      });
      await tx.project.delete({ where: { id: project.id } });
      const credentialIds = sources.flatMap((s) => (s.credentialId ? [s.credentialId] : []));
      if (credentialIds.length) await tx.connectorCredential.deleteMany({ where: { id: { in: credentialIds } } });
      await this.audit.record(principal, 'project.delete', `project:${project.id}`, { name: project.name }, tx);
    });
    for (const source of sources) {
      const prefix = source.type === 'UPLOAD' ? (source.config as { prefix?: string }).prefix : undefined;
      if (!prefix) continue;
      try {
        await this.storage.deletePrefix(prefix);
      } catch (err) {
        new Logger('Projects').warn(`Could not delete uploaded files for ${source.id}: ${(err as Error).message}`);
      }
    }
  }
}
