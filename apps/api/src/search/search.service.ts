import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { type SourceViewer, sourceSql } from '../sources/source-access.js';

export interface SearchParams {
  organizationId: string;
  projectId: string;
  query: string;
  topK: number;
  /** Required, so no caller can search without deciding whose view it is. Restricted sources are filtered out in SQL. */
  viewer: SourceViewer;
  sourceIds?: string[];
  sourceTypes?: ('UPLOAD' | 'S3' | 'POSTGRES' | 'REST' | 'MYSQL' | 'NOTION' | 'CONFLUENCE' | 'GOOGLE_DRIVE' | 'SLACK' | 'GITHUB')[];
}

export interface SearchHit {
  chunk_id: string;
  content: string;
  score: number;
  heading_path: string[];
  source: {
    document_id: string;
    title: string | null;
    page: number | null;
    source_id: string;
    source_type: string;
    external_id: string;
  };
}

/** Candidates taken from each ranking before they are fused. */
const CANDIDATES = 50;
/** Reciprocal rank fusion constant; 60 is the value from the original paper and works well in practice. */
const RRF_K = 60;

/** The only index we ship: matches the migration that creates it. */
const INDEXED_MODEL = 'openai/text-embedding-3-small';
const INDEXED_DIMENSIONS = 1536;

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);
  private iterativeScan = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(EmbeddingProvider) private readonly embeddings: EmbeddingProvider,
  ) {}

  async onModuleInit(): Promise<void> {
    // pgvector 0.8+ can keep scanning an HNSW index until enough rows pass the tenant filter.
    const rows = await this.prisma.$queryRaw<{ extversion: string }[]>`SELECT extversion FROM pg_extension WHERE extname = 'vector'`;
    const [major = 0, minor = 0] = (rows[0]?.extversion ?? '0.0').split('.').map(Number);
    this.iterativeScan = major > 0 || minor >= 8;
    this.logger.log(`pgvector ${rows[0]?.extversion ?? 'missing'}; iterative index scans ${this.iterativeScan ? 'on' : 'off'}`);
  }

  /** Hybrid search: vector similarity and full-text rank, merged with reciprocal rank fusion. */
  async search(params: SearchParams): Promise<SearchHit[]> {
    const [vector] = await this.embeddings.embed([params.query]);
    if (!vector) return [];
    const literal = `[${vector.join(',')}]`;
    const dims = this.embeddings.dimensions;
    const modelId = this.embeddings.modelId;

    const filters: Prisma.Sql[] = [];
    if (params.sourceIds?.length) filters.push(Prisma.sql`AND d.source_id = ANY(${params.sourceIds}::uuid[])`);
    if (params.sourceTypes?.length) filters.push(Prisma.sql`AND s.type::text = ANY(${params.sourceTypes})`);
    filters.push(sourceSql(params.viewer));
    const extra = filters.length ? Prisma.join(filters, ' ') : Prisma.empty;

    // Use the HNSW index only for the model and size it was built for. The model and size are
    // inlined as literals (validated) so the planner can prove the partial index applies.
    const indexed = modelId === INDEXED_MODEL && dims === INDEXED_DIMENSIONS;
    const distance = indexed
      ? Prisma.sql`(e.embedding::vector(1536)) <=> ${literal}::vector(1536)`
      : Prisma.sql`e.embedding <=> ${literal}::vector`;
    const modelFilter = indexed
      ? Prisma.sql`e.model_id = 'openai/text-embedding-3-small' AND e.dimensions = 1536`
      : Prisma.sql`e.model_id = ${modelId} AND e.dimensions = ${dims}`;

    const run = (tx: Prisma.TransactionClient) => tx.$queryRaw<Row[]>`
      WITH
      vec AS (
        SELECT c.id, ROW_NUMBER() OVER (ORDER BY ${distance}) AS rnk
        FROM embeddings e
        JOIN chunks c ON c.id = e.chunk_id
        JOIN documents d ON d.active_version_id = c.document_version_id AND d.status = 'ACTIVE'
        JOIN data_sources s ON s.id = d.source_id
        WHERE e.organization_id = ${params.organizationId}::uuid AND e.project_id = ${params.projectId}::uuid
          AND ${modelFilter} ${extra}
        ORDER BY ${distance}
        LIMIT ${CANDIDATES}
      ),
      fts AS (
        SELECT c.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(c.content_tsv, q.tsq) DESC) AS rnk
        FROM chunks c
        JOIN documents d ON d.active_version_id = c.document_version_id AND d.status = 'ACTIVE'
        JOIN data_sources s ON s.id = d.source_id
        CROSS JOIN (SELECT plainto_tsquery('english', ${params.query}) AS tsq) q
        WHERE c.organization_id = ${params.organizationId}::uuid AND c.project_id = ${params.projectId}::uuid
          AND c.content_tsv @@ q.tsq ${extra}
        ORDER BY ts_rank_cd(c.content_tsv, q.tsq) DESC
        LIMIT ${CANDIDATES}
      ),
      fused AS (
        SELECT id, SUM(1.0 / (${RRF_K} + rnk))::float8 AS score
        FROM (SELECT id, rnk FROM vec UNION ALL SELECT id, rnk FROM fts) ranked
        GROUP BY id
        ORDER BY score DESC
        LIMIT ${params.topK}
      )
      SELECT f.score, c.id AS chunk_id, c.content, c.metadata,
             d.id AS document_id, d.title, d.external_id, s.id AS source_id, s.type::text AS source_type
      FROM fused f
      JOIN chunks c ON c.id = f.id
      JOIN documents d ON d.active_version_id = c.document_version_id
      JOIN data_sources s ON s.id = d.source_id
      ORDER BY f.score DESC, c.id`;

    const rows = await this.prisma.$transaction(async (tx) => {
      if (this.iterativeScan) await tx.$executeRaw`SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)`;
      return run(tx);
    });
    return rows.map(toHit);
  }
}

interface Row {
  score: number;
  chunk_id: string;
  content: string;
  metadata: { heading_path?: string[]; page_start?: number } | null;
  document_id: string;
  title: string | null;
  external_id: string;
  source_id: string;
  source_type: string;
}

function toHit(r: Row): SearchHit {
  return {
    chunk_id: r.chunk_id,
    content: r.content,
    score: Number(r.score),
    heading_path: r.metadata?.heading_path ?? [],
    source: {
      document_id: r.document_id,
      title: r.title,
      page: r.metadata?.page_start ?? null,
      source_id: r.source_id,
      source_type: r.source_type.toLowerCase(),
      external_id: r.external_id,
    },
  };
}
