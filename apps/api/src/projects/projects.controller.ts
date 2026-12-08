import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import { Prisma, type Project } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from './project-access.service.js';

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and single hyphens')
    .max(60)
    .optional(),
});

export function toProjectJson(p: Project) {
  return { id: p.id, name: p.name, slug: p.slug, created_at: p.createdAt.toISOString() };
}

@Controller('v1/projects')
export class ProjectsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @HttpCode(201)
  @UserOnly()
  @RequireScope('projects:write')
  async create(@CurrentPrincipal() principal: Principal, @Body() body: unknown) {
    const input = parse(createBody, body);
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
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'project';
}
