import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, RequireScope, UserOnly } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { parse } from '../common/validation.js';
import { PrismaService } from '../prisma/prisma.service.js';

const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Return entries older than this timestamp, from the previous page's `next_before`. */
  before: z.string().datetime().optional(),
  action: z.string().min(1).max(100).optional(),
});

/** Who the caller is and what the organization's team looks like. Dashboard users only. */
@Controller('v1')
export class AccountController {
  constructor(private readonly prisma: PrismaService) {}

  /** The signed-in user's role and permissions, so the dashboard can hide what they cannot do. */
  @Get('me')
  @UserOnly()
  async me(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw ApiError.forbidden('Dashboard users only');
    const [user, org] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: principal.userId } }),
      this.prisma.organization.findUniqueOrThrow({ where: { id: principal.organizationId } }),
    ]);
    return {
      user: { id: user.id, email: user.email, name: user.name },
      organization: { id: org.id, name: org.name, slug: org.slug },
      role: principal.role.toLowerCase(),
      scopes: principal.scopes,
    };
  }

  /**
   * Members of the organization who have signed in to this platform. Clerk owns invitations and role
   * changes; this is the read-only view the platform uses to authorise requests.
   */
  @Get('members')
  @UserOnly()
  @RequireScope('members:read')
  async members(@CurrentPrincipal() principal: Principal) {
    const rows = await this.prisma.membership.findMany({
      where: { organizationId: principal.organizationId },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    return {
      data: rows.map((m) => ({
        user_id: m.userId,
        email: m.user.email,
        name: m.user.name,
        role: m.role.toLowerCase(),
        joined_at: m.createdAt.toISOString(),
      })),
    };
  }

  /** Who changed what, newest first. Entries never contain secrets. */
  @Get('audit-logs')
  @UserOnly()
  @RequireScope('audit:read')
  async auditLogs(@CurrentPrincipal() principal: Principal, @Query() query: unknown) {
    const q = parse(auditQuery, query);
    const rows = await this.prisma.auditLog.findMany({
      where: {
        organizationId: principal.organizationId,
        ...(q.before ? { createdAt: { lt: new Date(q.before) } } : {}),
        ...(q.action ? { action: q.action } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      data: page.map((r) => ({
        id: r.id,
        actor: r.actor,
        action: r.action,
        target: r.target,
        metadata: r.metadata,
        created_at: r.createdAt.toISOString(),
      })),
      next_before: rows.length > q.limit ? page[page.length - 1]!.createdAt.toISOString() : null,
    };
  }
}
