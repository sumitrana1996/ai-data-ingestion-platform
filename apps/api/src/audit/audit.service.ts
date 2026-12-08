import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { actorOf, type Principal } from '../auth/principal.js';
import { PrismaService } from '../prisma/prisma.service.js';

type Db = Pick<PrismaService, 'auditLog'> | Prisma.TransactionClient;

/** Append-only record of who changed what. Never stores secrets. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    principal: Principal,
    action: string,
    target: string,
    metadata: Prisma.InputJsonObject = {},
    db: Db = this.prisma,
  ): Promise<void> {
    await db.auditLog.create({
      data: { organizationId: principal.organizationId, actor: actorOf(principal), action, target, metadata },
    });
  }
}
