"""A TEST job checks a source without retries, without pausing it and without touching its index."""

from __future__ import annotations

from typing import Any

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.config import Settings
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.processing import PlaceholderProcessor
from ingest_worker.queue import ClaimedJob
from ingest_worker.runner import Worker

from ..conftest import Factory


class Stub(PlaceholderProcessor):
    def __init__(self, outcome: Exception | dict[str, int]) -> None:
        self.outcome = outcome

    def test(self, job: ClaimedJob) -> dict[str, int]:
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome

    def run(self, job: ClaimedJob, report: Any) -> dict[str, int]:
        raise AssertionError("a test job must never run a sync")


def run_test_job(
    db: Factory, pool: ConnectionPool[Any], settings: Settings, outcome: Exception | dict[str, int]
) -> tuple[dict[str, Any], str]:
    ids = db.pipeline()
    job_id = db.job(ids)
    db.conn.execute("UPDATE ingestion_jobs SET trigger = 'TEST' WHERE id = %s", (job_id,))
    Worker(settings, pool, processor_factory=lambda _job: Stub(outcome)).run_once()
    status = db.conn.execute("SELECT status::text FROM data_sources WHERE id = %s", (ids["source"],)).fetchone()
    assert status is not None
    return db.get_job(job_id), status[0]


def test_passing_test_succeeds_and_keeps_the_numbers(
    db: Factory, pool: ConnectionPool[Any], settings: Settings
) -> None:
    job, source_status = run_test_job(db, pool, settings, {"ok": 1, "sample_rows": 3})
    assert job["status"] == "SUCCEEDED" and job["counters"] == {"ok": 1, "sample_rows": 3}
    assert source_status == "ACTIVE"


@pytest.mark.parametrize(
    "error",
    [
        AuthError("bad password", code="db_auth_failed"),
        ConfigError("no table", code="db_object_not_found"),
        TransientError("down", code="db_unreachable"),
    ],
)
def test_failing_test_is_final_and_never_pauses_the_source(
    db: Factory, pool: ConnectionPool[Any], settings: Settings, error: Exception
) -> None:
    job, source_status = run_test_job(db, pool, settings, error)
    assert job["status"] == "FAILED"  # no retry, even for transient errors
    assert job["error_code"] == error.code  # type: ignore[attr-defined]
    assert source_status == "ACTIVE"


def test_unexpected_errors_do_not_leak_details(db: Factory, pool: ConnectionPool[Any], settings: Settings) -> None:
    job, _ = run_test_job(db, pool, settings, RuntimeError("password=hunter2"))
    assert job["status"] == "FAILED" and job["error_code"] == "internal_error"
    assert "hunter2" not in job["error_message"]


def test_the_connector_version_is_recorded_on_every_job(
    db: Factory, pool: ConnectionPool[Any], settings: Settings
) -> None:
    class Versioned(Stub):
        connector_version = "2.3.4"

    ids = db.pipeline()
    sync_id = db.job(ids)
    Worker(settings, pool, processor_factory=lambda _job: Versioned({"ok": 1})).run_once()
    assert db.get_job(sync_id)["connector_version"] == "2.3.4"
    test_id = db.job(db.pipeline())
    db.conn.execute("UPDATE ingestion_jobs SET trigger = 'TEST' WHERE id = %s", (test_id,))
    Worker(settings, pool, processor_factory=lambda _job: Versioned({"ok": 1})).run_once()
    assert db.get_job(test_id)["connector_version"] == "2.3.4"
