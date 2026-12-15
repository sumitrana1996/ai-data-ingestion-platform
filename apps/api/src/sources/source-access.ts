import type { Principal } from '../auth/principal.js';
import { Prisma } from '../generated/prisma/client.js';

/**
 * Who may retrieve a source's content. The one rule, used by every read path (search, chat answers and
 * citations, documents, MCP, jobs, memory links):
 *
 * - A PROJECT source is visible to everyone in the project.
 * - A RESTRICTED source is visible to organization owners and admins, and to the members listed in
 *   source_members. API keys are not people, so they never see a RESTRICTED source.
 */
export type SourceViewer = { kind: 'all' } | { kind: 'user'; userId: string } | { kind: 'public' };

export const PUBLIC_VIEWER: SourceViewer = { kind: 'public' };

export function viewerOf(principal: Principal): SourceViewer {
  if (principal.kind === 'api_key') return PUBLIC_VIEWER;
  return principal.role === 'MEMBER' ? { kind: 'user', userId: principal.userId } : { kind: 'all' };
}

/** Prisma filter for a DataSource query. Spread it into `where`; use `{ source: sourceWhere(v) }` from a document. */
export function sourceWhere(viewer: SourceViewer): Prisma.DataSourceWhereInput {
  switch (viewer.kind) {
    case 'all':
      return {};
    case 'public':
      return { visibility: 'PROJECT' };
    case 'user':
      return { OR: [{ visibility: 'PROJECT' }, { members: { some: { userId: viewer.userId } } }] };
  }
}

/** Raw SQL condition (with a leading AND) for a query that has data_sources under `alias`. */
export function sourceSql(viewer: SourceViewer, alias = 's'): Prisma.Sql {
  const col = Prisma.raw(`${alias}.visibility`);
  const id = Prisma.raw(`${alias}.id`);
  switch (viewer.kind) {
    case 'all':
      return Prisma.empty;
    case 'public':
      return Prisma.sql`AND ${col} = 'PROJECT'`;
    case 'user':
      return Prisma.sql`AND (${col} = 'PROJECT' OR EXISTS (
        SELECT 1 FROM source_members sm WHERE sm.source_id = ${id} AND sm.user_id = ${viewer.userId}::uuid))`;
  }
}
