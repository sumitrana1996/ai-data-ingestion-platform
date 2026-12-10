# Monitoring

The API serves Prometheus metrics at `GET /metrics` when `METRICS_TOKEN` (at least 16 characters) is set; without it the endpoint does not exist. Prometheus sends the token as a bearer token. The worker needs no endpoint: queue, job and source numbers are read from the database whenever the API is scraped, so they describe the whole system.

| File | What it is |
| --- | --- |
| `prometheus-scrape.example.yml` | Scrape job for the API with the bearer token |
| `prometheus-alerts.yml` | Alert rules: queue backlog, workers down, job failure rate, paused sources, API down, 5xx rate, search latency, database errors |
| `grafana-dashboard.json` | Grafana dashboard (import it and pick your Prometheus data source) |

## Metrics

| Metric | Meaning |
| --- | --- |
| `ingest_jobs_active{status}` | Queued and in-progress jobs |
| `ingest_oldest_queued_job_age_seconds` | How long the longest-waiting ready job has waited |
| `ingest_jobs_stale_leases` | In-progress jobs nobody is renewing (workers down) |
| `ingest_jobs_finished_last_hour{status}` | Jobs finished in the last hour by final status |
| `ingest_sources_paused` | Sources paused after a credential failure |
| `ingest_http_request_duration_seconds` | Request histogram by method, route pattern and status class |
| `ingest_metrics_collect_errors_total` | Failed database reads while collecting (the numbers above go stale) |
| `process_*`, `nodejs_*` | Standard process and runtime metrics |

## On AWS

Use Amazon Managed Service for Prometheus with an ADOT collector (or a Prometheus server in the same VPC) to scrape the API tasks, and Amazon Managed Grafana for the dashboard. Put the token in Secrets Manager and pass it to both the API (`METRICS_TOKEN`) and the collector. Route the alerts through Alertmanager or an AMP alert manager to SNS, email or your pager. Keep `/metrics` reachable only from inside the VPC: do not expose it through the public load balancer.
