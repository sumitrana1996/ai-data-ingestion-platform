"""Integration fixtures: a real Postgres database built from the API's Prisma migrations,
so the worker is always tested against the exact production schema."""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.config import Settings

MIGRATIONS = Path(__file__).resolve().parents[2] / "apps" / "api" / "prisma" / "migrations"
ADMIN_URL = os.environ.get("TEST_DATABASE_ADMIN_URL", "postgresql://postgres:postgres@localhost:5432/postgres")
DB_NAME = os.environ.get("TEST_WORKER_DATABASE_NAME", "ingest_worker_test")


def _db_url() -> str:
    base, _, _ = ADMIN_URL.rpartition("/")
    return f"{base}/{DB_NAME}"


@pytest.fixture(scope="session")
def database_url() -> str:
    with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
        admin.execute(f'DROP DATABASE IF EXISTS "{DB_NAME}" WITH (FORCE)')
        admin.execute(f'CREATE DATABASE "{DB_NAME}"')
    url = _db_url()
    with psycopg.connect(url, autocommit=True) as conn:
        for migration in sorted(MIGRATIONS.glob("*/migration.sql")):
            conn.execute(migration.read_text())  # type: ignore[call-overload]
    return url


@pytest.fixture
def pool(database_url: str) -> Iterator[ConnectionPool[Any]]:
    p: ConnectionPool[Any] = ConnectionPool(database_url, min_size=1, max_size=8, open=True)
    yield p
    p.close()


@pytest.fixture
def settings(database_url: str) -> Settings:
    return Settings(DATABASE_URL=database_url, WORKER_ID="test-worker", WORKER_LEASE_SECONDS=30)  # type: ignore[call-arg]


class Factory:
    """Inserts the minimum rows a job needs, the way the API would."""

    def __init__(self, conn: psycopg.Connection[Any]) -> None:
        self.conn = conn

    def pipeline(self, *, schedule_minutes: int | None = None, next_run_at: str | None = None) -> dict[str, str]:
        ids = {k: str(uuid.uuid4()) for k in ("org", "project", "source", "pipeline")}
        c = self.conn
        c.execute(
            "INSERT INTO organizations (id, clerk_org_id, name, slug, updated_at) VALUES (%s, %s, 'Org', %s, now())",
            (ids["org"], f"org_{ids['org']}", ids["org"]),
        )
        c.execute(
            "INSERT INTO projects (id, organization_id, name, slug, updated_at) VALUES (%s, %s, 'P', 'p', now())",
            (ids["project"], ids["org"]),
        )
        c.execute(
            "INSERT INTO data_sources (id, organization_id, project_id, type, name, updated_at)"
            " VALUES (%s, %s, %s, 'S3', 'bucket', now())",
            (ids["source"], ids["org"], ids["project"]),
        )
        c.execute(
            "INSERT INTO pipelines (id, organization_id, source_id, name, schedule_minutes, next_run_at, updated_at)"
            " VALUES (%s, %s, %s, 'default', %s, %s, now())",
            (ids["pipeline"], ids["org"], ids["source"], schedule_minutes, next_run_at),
        )
        return ids

    def job(self, ids: dict[str, str], *, max_attempts: int = 5, status: str = "QUEUED") -> str:
        job_id = str(uuid.uuid4())
        self.conn.execute(
            "INSERT INTO ingestion_jobs (id, organization_id, project_id, pipeline_id, status, idempotency_key,"
            " max_attempts, run_after, updated_at)"
            " VALUES (%s, %s, %s, %s, %s, %s, %s, now() - interval '1 second', now())",
            (job_id, ids["org"], ids["project"], ids["pipeline"], status, job_id, max_attempts),
        )
        return job_id

    def get_job(self, job_id: str) -> dict[str, Any]:
        with self.conn.cursor(row_factory=psycopg.rows.dict_row) as cur:
            cur.execute("SELECT *, status::text AS status FROM ingestion_jobs WHERE id = %s", (job_id,))
            row = cur.fetchone()
            assert row is not None
            return row


@pytest.fixture
def db(database_url: str) -> Iterator[Factory]:
    with psycopg.connect(database_url, autocommit=True) as conn:
        # Each test starts with an empty queue so claims are predictable.
        conn.execute("DELETE FROM ingestion_jobs")
        conn.execute("DELETE FROM usage_records")
        conn.execute("DELETE FROM source_sync_states")
        conn.execute("DELETE FROM documents")  # cascades to versions, chunks and embeddings
        yield Factory(conn)
