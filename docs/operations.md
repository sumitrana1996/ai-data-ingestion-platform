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

## Postgres connector safety

Customers choose the database address, so the worker treats it as untrusted: the connection is read-only with a statement timeout, TLS is required, the host must resolve to public addresses only (so a source cannot reach your VPC, metadata endpoint or database), and identifiers are validated and quoted. `ALLOW_PRIVATE_HOSTS=true` disables the address check and is for local development only. Never set it in staging or production.

The MySQL connector follows the same rules. Ask customers to create a read-only database user limited to the one table or view being indexed.

## REST connector safety

The API URL is also customer-chosen, so the worker only calls https URLs, checks the resolved address inside the socket connect (so the address it checks is the address it uses), refuses redirects, caps responses at 10 MB, times out requests, and limits runs to 200 pages and 100,000 records (a run that exceeds a limit fails rather than truncating, so records are never deleted by a partial read). `ALLOW_PRIVATE_HOSTS=true` relaxes the https and address rules and is for local development only.

Limitations: JSON responses only, GET only, no OAuth flows, and no incremental sync (every run reads the whole listing and skips unchanged records without re-embedding them).

## Load testing

`node scripts/load-search.mjs <api-url> <api-key> 10 20` prints throughput and latency percentiles. Run it against staging with a realistic index size. Record the p95 and the instance size in this file after the first run so later changes can be compared.

## Not yet in place

Dashboards and alarms (queue depth, job failure rate, p95 search latency), per-organization quotas, and automatic secret rotation.
