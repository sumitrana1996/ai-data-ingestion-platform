import { execFileSync } from 'node:child_process';
import pg from 'pg';

/**
 * Creates a fresh test database and applies the real migrations, so tests run
 * against the same schema (pgvector, partial indexes, generated columns) as production.
 */
export default async function setup(): Promise<void> {
  const base = process.env['TEST_DATABASE_ADMIN_URL'] ?? 'postgresql://postgres:postgres@localhost:5432/postgres';
  const dbName = process.env['TEST_DATABASE_NAME'] ?? 'ingest_api_test';
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const url = new URL(base);
  url.pathname = `/${dbName}`;
  process.env['DATABASE_URL'] = url.toString();
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, DATABASE_URL: url.toString() },
  });
}
