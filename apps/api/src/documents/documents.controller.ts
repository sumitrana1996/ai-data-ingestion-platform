import { Controller, Delete, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CurrentPrincipal, RequireScope } from '../auth/decorators.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/errors.js';
import { uuid } from '../common/ids.js';
import { parse } from '../common/validation.js';
import type { Document } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { sourceWhere, viewerOf } from '../sources/source-access.js';
import { ObjectStorage } from '../storage/object-storage.js';

const listQuery = z.object({
  project_id: uuid.optional(),
  source_id: uuid.optional(),
  status: z.enum(['ACTIVE', 'DELETED']).default('ACTIVE'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: uuid.optional(),
});

function toDocumentJson(d: Document) {
  return {
    id: d.id,
    project_id: d.projectId,
    source_id: d.sourceId,
    external_id: d.externalId,
    title: d.title,
    mime_type: d.mimeType,
    status: d.status,
    updated_at: d.updatedAt.toISOString(),
  };
}

@Controller('v1/documents')
export class DocumentsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccess,
    private readonly storage: ObjectStorage,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequireScope('documents:read')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: unknown) {
    const q = parse(listQuery, query);
    if (principal.kind === 'api_key' && q.project_id && q.project_id !== principal.projectId) {
      return { data: [], next_cursor: null };
    }
    const docs = await this.prisma.document.findMany({
      where: {
        ...this.access.scope(principal),
        status: q.status,
        source: sourceWhere(viewerOf(principal)),
        ...(q.project_id ? { projectId: q.project_id } : {}),
        ...(q.source_id ? { sourceId: q.source_id } : {}),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = docs.slice(0, q.limit);
    return { data: page.map(toDocumentJson), next_cursor: docs.length > q.limit ? (page.at(-1)?.id ?? null) : null };
  }

  /**
   * Removes a document and everything derived from it. Only for uploaded files: a document from
   * a connected bucket would simply come back on the next sync, so it must be deleted at the source.
   */
  @Delete(':documentId')
  @RequireScope('documents:write')
  async remove(@CurrentPrincipal() principal: Principal, @Param('documentId') documentId: string) {
    const doc = await this.prisma.document.findFirst({
      where: { id: parse(uuid, documentId), ...this.access.scope(principal), source: sourceWhere(viewerOf(principal)) },
      include: { source: true },
    });
    if (!doc) throw ApiError.notFound('Document');
    if (doc.source.type !== 'UPLOAD') {
      throw ApiError.conflict(
        'source_managed',
        'This document comes from a connected source. Delete the file there; it leaves the index on the next sync.',
      );
    }
    // Storage first: if it fails the document stays visible and the call can be retried.
    await this.storage.delete(doc.externalId);
    await this.prisma.$transaction(async (tx) => {
      await tx.chunk.deleteMany({
        where: { organizationId: doc.organizationId, documentVersion: { documentId: doc.id } },
      });
      await tx.document.update({ where: { id: doc.id }, data: { status: 'DELETED', activeVersionId: null } });
      await this.audit.record(principal, 'document.delete', `document:${doc.id}`, { source_id: doc.sourceId }, tx);
    });
    return { id: doc.id, status: 'DELETED' };
  }
}
