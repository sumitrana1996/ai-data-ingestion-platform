# Release 1 scope

The living spec is the "First Release Scope" doc in the project workspace. This file records the decisions the code depends on, so they travel with the repository.

## Goal

A production-grade service that takes a company's documents from an upload or an S3 bucket, keeps them in sync, and serves project-scoped search results to their AI apps through an API.

## Decisions

| Decision | Choice | Date |
| --- | --- | --- |
| First sources | File upload and S3 | 2026-12-08 |
| Control plane | NestJS modular monolith, Prisma, PostgreSQL 16 | 2026-12-08 |
| Data plane | Python workers, stateless, Postgres-backed job queue with leases | 2026-12-08 |
| Vectors and search | pgvector plus Postgres full-text (hybrid) | 2026-12-08 |
| Dashboard sign-in | Clerk (organizations and roles mirrored into Postgres on each request) | 2026-12-08 |
| Application access | Project-scoped API keys, SHA-256 hashed, shown once | 2026-12-08 |
| Secrets at rest | AES-256-GCM with an app key; AWS KMS envelope encryption later via `key_version` | 2026-12-08 |
| Hosting | Docker everywhere; AWS (ECS Fargate, RDS, S3) is the likely target | 2026-12-08, not final |

## Deferred

PostgreSQL and REST connectors, source ACL sync, SSO and SCIM, webhooks and alerts, billing, self-hosted deployment, extra embedding providers.

## Plan

1. Lock the release 1 scope (done).
2. Foundation: monorepo, data model, tenancy, auth, job queue, CI (this change).
3. Vertical slice: upload and S3 to parse, chunk, embed, search; dashboard; staging deploy.
4. Hardening: acceptance gate, backups, load tests; then the next connectors.
