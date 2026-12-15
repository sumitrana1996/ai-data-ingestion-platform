# AI-Ready Data Ingestion Platform

Connect company data once, keep it fresh and governed, and serve it to AI applications through a search API.

Release 1 scope: file upload and S3 sources, parsing and chunking, embeddings in pgvector, hybrid search, multi-tenant organizations and projects, API keys, and a job dashboard. The full scope is in [docs/release-1-scope.md](docs/release-1-scope.md).

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/api` | Control plane: NestJS + Prisma REST API. Auth (Clerk sessions and API keys), tenancy, sources, jobs, search. Owns the database schema and migrations. |
| `workers` | Data plane: Python workers that claim jobs from Postgres and run connectors, parsing, chunking and embedding. |
| `apps/web` | Dashboard (Next.js), coming in step 3. |
| `infra` | AWS infrastructure as code, coming with the staging deploy. |
| `docs` | Scope, architecture decisions and runbooks. |

## How it fits together

- The API never does heavy work. A sync request writes an `ingestion_jobs` row and returns `202`.
- Workers claim jobs with `FOR UPDATE SKIP LOCKED` and hold a renewable lease. A crashed worker's lease expires and another worker picks the job up. Every write is conditional on still holding the lease, so a cancelled job is never overwritten.
- Postgres is the only shared state: metadata, the job queue, chunks, vectors (pgvector) and full-text search.
- Every tenant-owned row carries `organization_id`. A resource in another organization always returns `404`, never `403`.
- Connector credentials are encrypted with AES-256-GCM before they reach the database and are never returned by the API.

## Local development

Requirements: Node 22 with pnpm 10, Python 3.12+ with [uv](https://docs.astral.sh/uv/), Docker.

```bash
cp .env.example .env
# Set CREDENTIALS_ENCRYPTION_KEY: openssl rand -base64 32
# Set CLERK_SECRET_KEY from the Clerk dashboard to sign in from the dashboard.
docker compose up --build
```

This starts Postgres with pgvector, SeaweedFS (S3-compatible, on http://localhost:8333), runs migrations, then starts the API on http://localhost:3000 and one worker.

To work on one part outside Docker, start just the infrastructure with `docker compose up postgres s3 s3-setup`, then:

```bash
# API
pnpm install
cd apps/api
cp ../../.env .env
pnpm prisma:migrate
pnpm build && pnpm start

# Worker
cd workers
uv sync
uv run ingest-worker
```

## Tests

Each part has two suites:

- **Unit tests** need nothing running and finish in about a second. They cover auth and scopes, API keys, encryption, config, validation, error handling, tenant access rules, job enqueueing and the worker's handling of every job outcome, using mocks or fakes for the database.
- **Integration tests** run against a real Postgres with pgvector (the one Docker Compose starts) and create their own throwaway databases. They cover the HTTP API end to end, tenant isolation, concurrent syncs, and the job queue's locking, leases, retries and scheduling.

```bash
pnpm --filter @ingest/api test:unit          # API unit tests
pnpm --filter @ingest/api test               # API unit + integration
pnpm --filter @ingest/api test:coverage      # with coverage report

cd workers
uv run pytest tests/unit                     # worker unit tests
uv run pytest --cov=ingest_worker            # worker unit + integration, with coverage
```

Unit tests live next to the code (`apps/api/src/**/*.spec.ts`) or in `workers/tests/unit`. Integration tests live in `apps/api/test` and `workers/tests/integration`.

CI runs lint, type checks, both suites with coverage, and both Docker builds on every pull request.

## Database changes

`apps/api/prisma/schema.prisma` is the source of truth. Create a migration with `pnpm --filter @ingest/api prisma:migrate:dev --name <change>`.

The first migration has hand-written SQL that Prisma cannot express: the pgvector extension, the generated full-text column with its GIN index, and the "one active job per pipeline" partial unique index. Prisma may propose dropping the GIN index in a new migration; delete those lines before committing.

## API quick tour

```bash
# Dashboard users authenticate with a Clerk session token; applications use a project API key
# (creating sources needs a key with the sources:write scope).
curl -X POST localhost:3000/v1/sources -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"type":"s3","name":"Policies","config":{"bucket":"acme-docs","prefix":"hr/","region":"us-east-1"}}'

curl -X POST localhost:3000/v1/sources/$SOURCE_ID/sync -H "Authorization: Bearer $KEY" -H "Idempotency-Key: sync-2026-12-08-001"

curl localhost:3000/v1/jobs/$JOB_ID -H "Authorization: Bearer $KEY"
```

Errors always look like `{"error": {"code": "job_already_active", "message": "...", "request_id": "req_..."}}`.

## MCP for external agents

The API is also a [Model Context Protocol](https://modelcontextprotocol.io) server (streamable HTTP, stateless, JSON responses), so agents such as Claude Desktop, Cursor or your own can retrieve indexed content.

- `POST /v1/mcp` serves every source in the key's project. `POST /v1/mcp/sources/:sourceId` serves one connector only.
- Authenticate with an API key: `Authorization: Bearer sk_...`. The key needs the `search:query` and `documents:read` scopes (both are in the default set). Dashboard sessions are refused; a key never reaches another project or organization.
- Tools: `search`, `get_document`, `list_documents`, and on the project endpoint `list_sources`. Searches count against usage and quota like `POST /v1/search`.
- The dashboard's Keys tab shows the URL and a client config snippet. Set `NEXT_PUBLIC_API_URL` on the web app to the API's public URL.

## Upload, index and search (step 3)

1. `POST /v1/sources` with `{"type":"upload","project_id":...,"name":...}` creates an upload source.
2. `POST /v1/sources/:id/files` (multipart field `files`, up to 10 files; txt, md, html, pdf, docx) stores the files and queues a sync. The worker extracts, chunks, embeds and indexes them.
3. `POST /v1/search` with `{"query":"...","top_k":5,"filters":{"source_ids":[],"source_types":[]}}` returns cited chunks, ranked by vector and full-text search merged with reciprocal rank fusion. API keys need the `search:query` scope and are bound to one project.
4. `GET /v1/documents` lists indexed documents; `DELETE /v1/documents/:id` removes an uploaded document. `GET /v1/usage` reports usage counts.

Embeddings use `EMBEDDINGS_PROVIDER=fake` locally (no key needed, not for production) or `openai` with `OPENAI_API_KEY`. The API and worker must use the same `EMBEDDING_MODEL` and `EMBEDDING_DIMENSIONS`.

## Dashboard

`apps/web` is a Next.js app (Clerk sign-in on its own `/sign-in` page via `NEXT_PUBLIC_CLERK_SIGN_IN_URL`, baked in by the Dockerfile, organization switcher) for creating projects, uploading files, watching syncs, searching and managing API keys. It calls the API through a server-side proxy at `/api/proxy`, so the API needs no CORS setup. Run it with `pnpm --filter @ingest/web dev` (port 3001) after copying `apps/web/.env.example` to `apps/web/.env.local`, or with `docker compose up` (the `web` service; set `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` in `.env`). Users must belong to a Clerk organization.

## Postgres source

`POST /v1/sources` with `type: "postgres"`, a `config` (`host`, `port`, `database`, `schema`, `table`, `id_column`, `text_columns`, optional `title_column`, `sslmode`) and a `credential` (`username`, `password`) indexes each row of a table as one document. The password is encrypted at rest and never returned. Set `watermark_column` (a timestamp or ever-increasing number that changes whenever a row does) to read only changed rows after the first pass. Incremental runs cannot see deleted rows, so a full pass runs every `full_refresh_hours` (default 24) and removes rows that are gone; rows with a NULL watermark are only picked up by full passes. See [docs/operations.md](docs/operations.md) for the safety rules, limits, backups and load testing.

## REST API source

`POST /v1/sources` with `type: "rest"` indexes each record of a JSON API as one document. `config`: `url` (https), `items_path` (dotted path to the list, empty if the response is the list), `id_field`, `text_fields`, optional `title_field`, `params`, and `pagination` (`{"type":"none"}`, `{"type":"page","size_param":"per_page","size":50}` or `{"type":"cursor","next_cursor_path":"meta.next"}`). The optional `credential` is `{"type":"bearer","token":...}`, `{"type":"header","name":...,"value":...}` or `{"type":"basic","username":...,"password":...}`; it is encrypted at rest and never returned. Records that disappear from the API are removed from search on the next sync.

## Testing a source

`POST /v1/sources/:id/test` queues a connection test. The worker checks that the saved configuration reaches the source and can read it (S3: the bucket and prefix list; Postgres: the table and every configured column, with a row estimate; REST: the first page, the records path and the ID and text fields) without indexing anything. Poll `GET /v1/jobs/:id`: `SUCCEEDED` means it works and `counters` hold what was found; `FAILED` carries the reason in `error`. A failed test is final (no retries) and never pauses the source. The dashboard has a "Test connection" button on every connected source.

## Connector versions

Every source records the connector version it was created with (`connector_version` on the source), and every job records the version of the connector code that ran it (`connector_version` on the job), so you can see which behaviour produced an index. Versions are bumped when behaviour changes. Saved configurations are never silently reinterpreted: a change that would alter what an existing configuration means must ship with an explicit migration. Current versions: S3 and uploads 1.0.0, Postgres 1.1.0 (added incremental sync, fully backward compatible), REST 1.0.0.

## MySQL / MariaDB source

`POST /v1/sources` with `type: "mysql"`, a `config` (`host`, `port` default 3306, `database`, `table`, `id_column`, `text_columns`, optional `title_column`) and a `credential` (`username`, `password`) indexes each row of a table as one document, with the same safety rules as the Postgres source (read-only session, TLS required, public addresses only, row limit). Version 1 reads the whole table each run and removes rows that are gone; there is no watermark mode yet. TLS is used without certificate or hostname verification, because the driver cannot verify a hostname while connecting to the pinned address.

## Notion source

`POST /v1/sources` with `type: "notion"`, an optional `config` (`max_pages`, default 5000) and a `credential` (`token`, an internal integration token) indexes every page shared with the integration. Create the integration at notion.so/my-integrations, then share the pages (or a parent page) with it. Each run lists the shared pages, skips pages whose `last_edited_time` has not changed, reads the rest block by block (headings, paragraphs, lists, to-dos, toggles, quotes, callouts, code; nesting up to 5 levels) and removes pages that are no longer shared or are archived. Exceeding `max_pages` fails the run rather than truncating, so a partial read never deletes data. Requests are paced to Notion's rate limit.

## Confluence source

`POST /v1/sources` with `type: "confluence"`, a `config` (`base_url` such as `https://acme.atlassian.net/wiki`, optional `space_keys`, optional `max_pages` default 5000) and a `credential` (`email`, `api_token` from id.atlassian.com) indexes the current pages the account can read. A run lists pages with their version numbers, skips pages whose version is unchanged, reads the body of the rest, and removes pages that are gone or no longer visible. The site address is checked like the REST source (https only, public addresses only, no redirects), nothing is ever written to Confluence, and exceeding `max_pages` fails the run so a partial read never deletes data.

## Google Drive source

`POST /v1/sources` with `type: "google_drive"`, a `config` (`folder_id`, optional `max_files` default 5000) and a `credential` (`client_email`, `private_key` from a Google service account key file) indexes a folder and its subfolders (five levels deep). Create a service account, enable the Drive API, and share the folder with the service account's email (Viewer is enough). We sign the token request ourselves and use only Google's fixed addresses; the `token_uri` inside a key file is ignored and never stored. Google Docs and Slides are exported as text, Sheets as CSV, and `.txt`, `.md`, `.html`, `.pdf`, `.docx`, `.csv` files are downloaded and extracted like uploads (files over 20 MB and other types are skipped). A run skips files whose modified time is unchanged, removes files that left the folder, and fails when the folder holds more than `max_files` files so a partial read never deletes data.

## Slack source

`POST /v1/sources` with `type: "slack"`, an optional `config` (`channel_ids`, `days` default 30 and at most 365, `max_messages` per channel default 20000) and a `credential` (`token`, a bot token) indexes channel conversations, one document per channel and UTC day, with thread replies listed under their parent. Create a Slack app with the scopes `channels:read` and `channels:history` (plus `groups:read` and `groups:history` for private channels, and `users:read` to show names instead of ids), install it, and invite the bot to each channel. Without `channel_ids`, every channel the bot is a member of is indexed. Each run re-reads the window; days whose text is unchanged cost no embeddings, and days that fall out of the window leave the index. Slack applies strict rate limits to conversation history, so the first run on a busy workspace can take a while; 429 responses are retried after the wait Slack asks for. A channel over `max_messages` fails the run instead of truncating.

## GitHub source

`POST /v1/sources` with `type: "github"`, a `config` (`repos` as `owner/name` entries, optional `include` of `docs` and/or `issues`, optional `api_url` for GitHub Enterprise Server, `max_items` default 5000) and a `credential` (`token`, a personal access token with read access to Contents, Issues and Pull requests) indexes Markdown and text files on each repository's default branch, and issues and pull requests with their first 100 comments. Files are found through the git tree and only re-read when their blob id changes; issues are only re-read when their updated time changes. Items that disappear leave the index, including everything from a repository removed from `repos`. A repository with too many files to list, or more than `max_items` items, fails the run instead of truncating. The API address follows the same safety rules as the REST source (https, public addresses, no redirects), and rate limit responses are retried after the reset time.
