# Operations guide

## Backups and restore

Postgres holds everything that matters: tenants, sources, encrypted credentials, documents, chunks, embeddings and the job queue. Object storage holds uploaded files. Embeddings can be rebuilt from the source files, but credentials and configuration cannot.

- **RDS (recommended on AWS):** enable automated backups with at least 14 days of retention and point-in-time recovery, enable deletion protection, and encrypt the instance with a customer-managed KMS key. Take a manual snapshot before every migration that drops or rewrites a column.
- **S3 uploads bucket:** enable versioning and a lifecycle rule that expires old noncurrent versions after 30 days; block all public access; default encryption on.
- **Restore drill:** at least quarterly, restore the latest snapshot into a scratch instance, run `prisma migrate deploy`, start the API against it, and confirm a search returns results. A backup that has never been restored is not a backup.
- **Secrets:** `CREDENTIALS_ENCRYPTION_KEY` must be stored in a secrets manager and backed up separately from the database. Losing it makes every stored source credential unreadable (users would have to re-enter them). Rotating it requires re-encrypting `connector_credentials`; `key_version` exists for that.

## Limits and abuse protection

| Control | Default | Setting |
| --- | --- | --- |
| Requests per caller per route | 600/min | `RATE_LIMIT_PER_MINUTE` |
| Search | 120/min per caller | code (`@RateLimit`) |
| Uploads | 30/min per caller | code (`@RateLimit`) |
| Upload size | 100 MB per file, 10 files per request | `MAX_FILE_MB` |
| Postgres source rows | 100,000 per table | source `max_rows` |
| Postgres query time | 60 s | code |
| REST pages / records / response size | 200 / 100,000 / 10 MB | source `max_pages`, `max_items`, code |

Rate limit counters live in Redis when `REDIS_URL` is set (docker compose sets it), so every API instance shares one limit per caller and route. Without `REDIS_URL` they are per API process, and with several instances the real limit is higher by the instance count. Redis only holds short-lived counters (each key expires after the one-minute window), so it needs no persistence or backups. If Redis is slow or unreachable the API keeps serving and counts in memory per instance, logging a warning at most every 30 seconds; it never rejects requests because Redis is down. For AWS use ElastiCache for Redis (a `redis://` or `rediss://` URL).

## Metrics, dashboards and alarms

Set `METRICS_TOKEN` (16+ characters) and the API serves Prometheus metrics at `GET /metrics` for scrapers that send it as a bearer token; without a token the endpoint does not exist. Keep it reachable from inside your network only. It reports the queue (jobs by status, how long the oldest ready job has waited), worker health (jobs whose lease nobody renews), jobs finished in the last hour by status, paused sources, and request timings by route (so search latency has its own series), plus standard process metrics. Queue and job numbers come from the database, so they are correct whichever API instance is scraped and the worker needs no port.

`deploy/monitoring/` has a scrape example, alert rules (queue backlog, workers down, job failure rate, paused sources, API down, 5xx rate, search p95, database errors) and a Grafana dashboard; its README covers AWS. A test checks that every metric those files use is really exposed. If the database cannot be read, `/metrics` still answers, the database-backed numbers keep their last values, and `ingest_metrics_collect_errors_total` rises, which has its own alert.

## Per-organization quotas

Four limits apply to every organization, all unlimited by default:

| Limit | Default setting | Enforced |
| --- | --- | --- |
| Projects | `QUOTA_MAX_PROJECTS` | API, when creating a project |
| Sources | `QUOTA_MAX_SOURCES` | API, when creating a source |
| Indexed documents | `QUOTA_MAX_DOCUMENTS` (API and worker) | API, when starting a manual sync or retry; worker, when a job starts |
| Searches per calendar month (UTC) | `QUOTA_MAX_SEARCHES_PER_MONTH` | API, on every search |

`0` means unlimited. To give one organization different limits, insert or update a row in `organization_quotas`; a `NULL` column uses the default and `0` means unlimited for that organization:

```sql
INSERT INTO organization_quotas (organization_id, max_documents, max_searches_per_month)
VALUES ('<organization uuid>', 50000, 0)
ON CONFLICT (organization_id) DO UPDATE
SET max_documents = EXCLUDED.max_documents, max_searches_per_month = EXCLUDED.max_searches_per_month, updated_at = now();
```

Changes take effect on the next request or job; nothing needs a restart. Reaching a limit answers `403` with code `quota_exceeded` and `details` of `{quota, limit, used}`. `GET /v1/quotas` (scope `usage:read`) shows an organization's limits and current usage, and the dashboard's "Usage & limits" tab shows the same with a warning from 80% used.

The document limit is checked when a job starts, so a single sync that begins just under the limit can finish somewhat over it. A full index also stops syncs that would only update or remove documents, so free space by deleting documents or sources, or raise the limit. Set `QUOTA_MAX_DOCUMENTS` the same on the API and the worker. Searches over the monthly limit are refused rather than billed, and the count is the number of `searches` usage records this month.

## Managing sources and projects

- `PATCH /v1/sources/:id` changes the name, the schedule (`schedule_minutes`, 5 to 10080, or `null` for manual only), the status (`ACTIVE` or `PAUSED`) and replaces the stored credential. Credentials are validated like at creation, stored encrypted and never returned. Sending `config` replaces the source's settings (bucket, table, URL and so on) and is validated like at creation; incremental sync checkpoints are cleared so the next sync starts afresh, and it removes documents that no longer match. Upload sources have no editable settings.
- `DELETE /v1/sources/:id` cancels the source's running jobs, removes its documents, search index entries, sync history and credential, and deletes uploaded files from object storage (best effort; a failure is logged).
- `PATCH` and `DELETE /v1/projects/:id` rename or delete a project and everything in it, including API keys. Both are for signed-in dashboard users only, not API keys. Usage records and the audit log are kept.
- The dashboard exposes all of this: source rows (pause, resume, edit, replace credentials, delete), retry and cancel on sync jobs, an S3 form, and a Project settings tab.

## Team, roles and activity

Clerk owns people: invitations, role changes and removal happen in its organization menu in the dashboard header. The platform mirrors each person's role when they sign in. Admins and owners can do everything; members can search, run syncs and read sources, jobs, documents and usage.

- `GET /v1/me` returns the signed-in user's role and scopes; the dashboard uses it to hide what the user cannot do.
- `GET /v1/members` (admins) lists mirrored members. People appear after their first sign-in.
- `GET /v1/audit-logs` (admins) lists who changed what, newest first. Page with `before` set to the previous page's `next_before`; filter with `action`. These three endpoints are for signed-in users only, never API keys.

## Postgres connector safety

Customers choose the database address, so the worker treats it as untrusted: the connection is read-only with a statement timeout, TLS is required, the host must resolve to public addresses only (so a source cannot reach your VPC, metadata endpoint or database), and identifiers are validated and quoted. `ALLOW_PRIVATE_HOSTS=true` disables the address check and is for local development only. Never set it in staging or production.

The MySQL connector follows the same rules. Ask customers to create a read-only database user limited to the one table or view being indexed.

## REST connector safety

The API URL is also customer-chosen, so the worker only calls https URLs, checks the resolved address inside the socket connect (so the address it checks is the address it uses), refuses redirects, caps responses at 10 MB, times out requests, and limits runs to 200 pages and 100,000 records (a run that exceeds a limit fails rather than truncating, so records are never deleted by a partial read). `ALLOW_PRIVATE_HOSTS=true` relaxes the https and address rules and is for local development only.

Limitations: JSON responses only, GET only, no OAuth flows, and no incremental sync (every run reads the whole listing and skips unchanged records without re-embedding them).

## Load testing

`node scripts/load-search.mjs <api-url> <api-key> 10 20` prints throughput and latency percentiles. Run it against staging with a realistic index size. Record the p95 and the instance size in this file after the first run so later changes can be compared.

## Not yet in place

Automatic secret rotation, and a usage and limits page in the dashboard.
