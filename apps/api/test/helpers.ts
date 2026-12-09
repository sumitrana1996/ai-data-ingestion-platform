import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.factory.js';
import { type SessionClaims, SessionVerifier } from '../src/auth/session-verifier.js';
import { loadConfig } from '../src/config.js';
import { ObjectStorage, InMemoryObjectStorage } from '../src/storage/object-storage.js';

export const ENCRYPTION_KEY = randomBytes(32).toString('base64');

/**
 * Stands in for Clerk. A token "user:<id>|org:<id>|role:<role>" is accepted as a
 * verified session for that user, organization and role.
 */
class FakeSessionVerifier extends SessionVerifier {
  async verify(token: string): Promise<SessionClaims | null> {
    const m = /^user:([^|]+)\|org:([^|]+)\|role:([^|]+)$/.exec(token);
    if (!m) return null;
    return { clerkUserId: m[1]!, clerkOrgId: m[2]!, orgSlug: m[2]!.toLowerCase(), orgRole: `org:${m[3]}` };
  }
}

export function session(user: string, org: string, role: 'admin' | 'member' = 'admin'): string {
  return `Bearer user:${user}|org:${org}|role:${role}`;
}

export async function startApp(env: Record<string, string> = {}): Promise<{ app: INestApplication; http: ReturnType<typeof request> }> {
  const dbUrl = new URL(process.env['TEST_DATABASE_ADMIN_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/postgres');
  dbUrl.pathname = `/${process.env['TEST_DATABASE_NAME'] ?? 'ingest_api_test'}`;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: dbUrl.toString(),
    CREDENTIALS_ENCRYPTION_KEY: ENCRYPTION_KEY,
    EMBEDDINGS_PROVIDER: 'fake',
    EMBEDDING_DIMENSIONS: '32',
    MAX_FILE_MB: '1',
    ...env,
  });
  const app = await createApp(config, (module) => {
    module.providers = (module.providers ?? []).map((p) => {
      if (typeof p !== 'object' || !('provide' in p)) return p;
      if (p.provide === SessionVerifier) return { provide: SessionVerifier, useClass: FakeSessionVerifier };
      if (p.provide === ObjectStorage) return { provide: ObjectStorage, useValue: new InMemoryObjectStorage() };
      return p;
    });
  });
  await app.init();
  return { app, http: request(app.getHttpServer()) };
}

let counter = 0;
/** Unique names so tests never collide, even when run together. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter}`;
}

export interface Seeded {
  documentId: string;
  chunkIds: string[];
}

/**
 * Inserts an indexed document the way the worker would: a document, an active version, and one chunk
 * per text with its embedding. Embeddings come from the same provider the API uses for queries.
 */
export async function seedDocument(
  app: INestApplication,
  opts: {
    projectId: string;
    sourceId: string;
    key: string;
    texts: string[];
    withEmbeddings?: boolean;
    status?: 'ACTIVE' | 'DELETED';
    activate?: boolean;
    metadata?: Record<string, unknown>;
    title?: string;
  },
): Promise<Seeded> {
  const { PrismaService } = await import('../src/prisma/prisma.service.js');
  const { EmbeddingProvider } = await import('../src/embeddings/embedding-provider.js');
  const prisma = app.get(PrismaService);
  const embeddings = app.get(EmbeddingProvider);
  const project = await prisma.project.findUniqueOrThrow({ where: { id: opts.projectId } });
  const org = project.organizationId;

  const doc = await prisma.document.create({
    data: {
      organizationId: org,
      projectId: project.id,
      sourceId: opts.sourceId,
      externalId: opts.key,
      title: opts.title ?? opts.key,
      status: opts.status ?? 'ACTIVE',
    },
  });
  const version = await prisma.documentVersion.create({
    data: { organizationId: org, documentId: doc.id, versionNo: 1, contentHash: `hash-${doc.id}` },
  });
  if (opts.activate !== false && (opts.status ?? 'ACTIVE') === 'ACTIVE') {
    await prisma.document.update({ where: { id: doc.id }, data: { activeVersionId: version.id } });
  }
  const vectors = await embeddings.embed(opts.texts);
  const chunkIds: string[] = [];
  for (const [i, text] of opts.texts.entries()) {
    const chunk = await prisma.chunk.create({
      data: {
        organizationId: org,
        projectId: project.id,
        documentVersionId: version.id,
        ordinal: i,
        content: text,
        metadata: { heading_path: ['Handbook'], page_start: i + 1, ...opts.metadata },
      },
    });
    chunkIds.push(chunk.id);
    if (opts.withEmbeddings !== false) {
      await prisma.$executeRaw`
        INSERT INTO embeddings (id, organization_id, project_id, chunk_id, model_id, dimensions, embedding)
        VALUES (gen_random_uuid(), ${org}::uuid, ${project.id}::uuid, ${chunk.id}::uuid, ${embeddings.modelId},
                ${embeddings.dimensions}, ${`[${vectors[i]!.join(',')}]`}::vector)`;
    }
  }
  return { documentId: doc.id, chunkIds };
}
