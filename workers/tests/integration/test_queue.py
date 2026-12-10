"""Job queue behaviour against real Postgres: claiming, leases, retries, cancellation, scheduling."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import psycopg
from psycopg_pool import ConnectionPool

from ingest_worker.config import Settings
from ingest_worker.errors import AuthError, ConfigError, LeaseLostError, TransientError
from ingest_worker.processing import Counters, StageReporter
from ingest_worker.queue import ClaimedJob, JobQueue, enqueue_due_schedules
from ingest_worker.runner import Worker

from ..conftest import Factory


class Scripted:
    """A processor whose outcome each test chooses."""

    def __init__(self, outcome: Exception | Counters) -> None:
        self.outcome = outcome
        self.stages: list[str] = []

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        for stage in ("EXTRACTING", "NORMALIZING", "INDEXING"):
            report(stage, {"discovered": 2})
            self.stages.append(stage)
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


def worker(settings: Settings, pool: ConnectionPool[Any], processor: Any) -> Worker:
    return Worker(settings, pool, processor_factory=lambda _job: processor)


def test_successful_job_walks_every_stage(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    processor = Scripted({"discovered": 2, "indexed": 2, "failed": 0})
    claimed = worker(settings, pool, processor).run_once()

    assert claimed is not None and claimed.id == job_id and claimed.source_type == "S3"
    assert processor.stages == ["EXTRACTING", "NORMALIZING", "INDEXING"]
    row = db.get_job(job_id)
    assert row["status"] == "SUCCEEDED"
    assert row["counters"] == {"discovered": 2, "indexed": 2, "failed": 0}
    assert row["lease_owner"] is None and row["finished_at"] is not None


def test_item_failures_end_partial(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    worker(settings, pool, Scripted({"discovered": 3, "indexed": 2, "failed": 1})).run_once()
    assert db.get_job(job_id)["status"] == "PARTIAL"


def test_transient_errors_requeue_with_backoff(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    worker(settings, pool, Scripted(TransientError("S3 timed out", code="s3_timeout"))).run_once()
    row = db.get_job(job_id)
    assert row["status"] == "QUEUED"
    assert row["attempts"] == 1
    assert row["error_code"] == "s3_timeout"
    assert row["lease_owner"] is None
    # Not claimable until the backoff has passed.
    assert worker(settings, pool, Scripted({})).run_once() is None


def test_transient_errors_fail_after_max_attempts(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline(), max_attempts=2)
    w = worker(settings, pool, Scripted(TransientError("boom")))
    for _ in range(2):
        w.run_once()
        db.conn.execute("UPDATE ingestion_jobs SET run_after = now() - interval '1 second' WHERE id = %s", (job_id,))
    row = db.get_job(job_id)
    assert row["status"] == "FAILED" and row["attempts"] == 2


def test_config_errors_fail_without_retry(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    worker(settings, pool, Scripted(ConfigError("Bucket does not exist", code="bucket_not_found"))).run_once()
    row = db.get_job(job_id)
    assert (row["status"], row["error_code"], row["attempts"]) == ("FAILED", "bucket_not_found", 1)


def test_auth_errors_fail_and_pause_the_source(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    ids = db.pipeline()
    job_id = db.job(ids)
    worker(settings, pool, Scripted(AuthError("Access denied by S3"))).run_once()
    assert db.get_job(job_id)["status"] == "FAILED"
    status = db.conn.execute("SELECT status::text FROM data_sources WHERE id = %s", (ids["source"],)).fetchone()
    assert status == ("PAUSED",)


def test_unexpected_errors_are_retried_without_leaking_details(
    settings: Settings, pool: ConnectionPool[Any], db: Factory
) -> None:
    job_id = db.job(db.pipeline())
    worker(settings, pool, Scripted(RuntimeError("password=hunter2"))).run_once()
    row = db.get_job(job_id)
    assert row["status"] == "QUEUED" and row["error_code"] == "internal_error"
    assert "hunter2" not in row["error_message"]


def test_each_job_is_claimed_by_exactly_one_worker(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_ids = {db.job(db.pipeline()) for _ in range(10)}

    def claim(i: int) -> list[str]:
        with pool.connection() as conn:
            q = JobQueue(conn, f"w{i}", 30)
            got = []
            while (job := q.claim()) is not None:
                got.append(job.id)
            return got

    with ThreadPoolExecutor(max_workers=5) as ex:
        results = [j for r in ex.map(claim, range(5)) for j in r]
    assert sorted(results) == sorted(job_ids)


def test_expired_lease_is_reclaimed_and_stale_worker_cannot_write(pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    with pool.connection() as c1, pool.connection() as c2:
        crashed = JobQueue(c1, "crashed-worker", 30)
        first = crashed.claim()
        assert first is not None
        db.conn.execute("UPDATE ingestion_jobs SET lease_until = now() - interval '1 second' WHERE id = %s", (job_id,))

        rescuer = JobQueue(c2, "rescuer", 30)
        second = rescuer.claim()
        assert second is not None and second.id == job_id and second.attempts == 2

        try:
            crashed.complete(first, {"indexed": 1})
            raise AssertionError("stale worker must not be able to finish the job")
        except LeaseLostError:
            pass
        rescuer.complete(second, {"indexed": 1})
    assert db.get_job(job_id)["status"] == "SUCCEEDED"
    attempts = db.conn.execute("SELECT count(*) FROM job_attempts WHERE job_id = %s", (job_id,)).fetchone()
    assert attempts == (2,)


def test_repeated_crashes_stop_after_max_attempts(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline(), max_attempts=1)
    db.conn.execute(
        "UPDATE ingestion_jobs SET status = 'INDEXING', attempts = 1, lease_owner = 'dead',"
        " lease_until = now() - interval '1 second' WHERE id = %s",
        (job_id,),
    )
    worker(settings, pool, Scripted({})).run_once()
    row = db.get_job(job_id)
    assert (row["status"], row["error_code"]) == ("FAILED", "attempts_exhausted")


def test_cancelling_a_running_job_stops_the_worker(settings: Settings, pool: ConnectionPool[Any], db: Factory) -> None:
    job_id = db.job(db.pipeline())
    started, release = threading.Event(), threading.Event()

    class Slow:
        def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
            report("EXTRACTING")
            started.set()
            release.wait(5)
            report("NORMALIZING")  # raises LeaseLostError: the job was cancelled meanwhile
            return {"indexed": 1}

    t = threading.Thread(target=worker(settings, pool, Slow()).run_once)
    t.start()
    assert started.wait(5)
    # What POST /v1/jobs/:id/cancel does.
    db.conn.execute(
        "UPDATE ingestion_jobs SET status = 'CANCELLED', finished_at = now(), lease_owner = NULL,"
        " lease_until = NULL WHERE id = %s",
        (job_id,),
    )
    release.set()
    t.join(5)
    assert db.get_job(job_id)["status"] == "CANCELLED"


def test_scheduler_enqueues_due_pipelines_once(database_url: str, db: Factory) -> None:
    due = db.pipeline(schedule_minutes=60, next_run_at="2000-01-01T00:00:00Z")
    not_due = db.pipeline(schedule_minutes=60, next_run_at="2999-01-01T00:00:00Z")
    manual = db.pipeline()

    with psycopg.connect(database_url, autocommit=True) as conn:
        assert enqueue_due_schedules(conn) == 1
        # Already advanced, so a second pass (or a second worker) adds nothing.
        assert enqueue_due_schedules(conn) == 0

    rows = db.conn.execute(
        "SELECT pipeline_id::text, trigger::text FROM ingestion_jobs WHERE pipeline_id = ANY(%s::uuid[])",
        ([due["pipeline"], not_due["pipeline"], manual["pipeline"]],),
    ).fetchall()
    assert rows == [(due["pipeline"], "SCHEDULE")]


def test_scheduler_skips_pipelines_with_an_active_job_and_paused_sources(database_url: str, db: Factory) -> None:
    busy = db.pipeline(schedule_minutes=5, next_run_at="2000-01-01T00:00:00Z")
    db.job(busy)
    paused = db.pipeline(schedule_minutes=5, next_run_at="2000-01-01T00:00:00Z")
    db.conn.execute("UPDATE data_sources SET status = 'PAUSED' WHERE id = %s", (paused["source"],))

    with psycopg.connect(database_url, autocommit=True) as conn:
        assert enqueue_due_schedules(conn) == 0


def add_documents(db: Factory, ids: dict[str, str], count: int, status: str = "ACTIVE") -> None:
    for i in range(count):
        db.conn.execute(
            "INSERT INTO documents (id, organization_id, project_id, source_id, external_id, status, updated_at)"
            " VALUES (gen_random_uuid(), %s, %s, %s, %s, %s::document_status, now())",
            (ids["org"], ids["project"], ids["source"], f"doc-{status}-{i}", status),
        )


def _quota_run(
    db: Factory, pool: ConnectionPool[Any], database_url: str, limit: int, ids: dict[str, str]
) -> tuple[str, Any]:
    job_id = db.job(ids)
    quota_settings = Settings(  # type: ignore[call-arg]
        DATABASE_URL=database_url, WORKER_ID="quota-worker", WORKER_LEASE_SECONDS=30, QUOTA_MAX_DOCUMENTS=limit
    )
    processor = Scripted({"discovered": 1, "indexed": 1, "failed": 0})
    worker(quota_settings, pool, processor).run_once()
    return db.get_job(job_id)["status"], db.get_job(job_id)


def test_job_fails_without_running_when_the_default_document_limit_is_reached(
    pool: ConnectionPool[Any], db: Factory, database_url: str
) -> None:
    ids = db.pipeline()
    add_documents(db, ids, 3)
    status, row = _quota_run(db, pool, database_url, 3, ids)
    assert status == "FAILED" and row["error_code"] == "quota_exceeded"
    assert "limit of 3" in row["error_message"]


def test_deleted_documents_do_not_count_and_zero_means_unlimited(
    pool: ConnectionPool[Any], db: Factory, database_url: str
) -> None:
    ids = db.pipeline()
    add_documents(db, ids, 5, status="DELETED")
    add_documents(db, ids, 2)
    assert _quota_run(db, pool, database_url, 3, ids)[0] == "SUCCEEDED"
    assert _quota_run(db, pool, database_url, 0, ids)[0] == "SUCCEEDED"


def test_an_organization_override_beats_the_default_in_both_directions(
    pool: ConnectionPool[Any], db: Factory, database_url: str
) -> None:
    ids = db.pipeline()
    add_documents(db, ids, 5)
    db.conn.execute("INSERT INTO organization_quotas (organization_id, max_documents) VALUES (%s, 10)", (ids["org"],))
    assert _quota_run(db, pool, database_url, 2, ids)[0] == "SUCCEEDED"  # raised above the default
    db.conn.execute("UPDATE organization_quotas SET max_documents = 5 WHERE organization_id = %s", (ids["org"],))
    assert _quota_run(db, pool, database_url, 0, ids)[0] == "FAILED"  # lowered below a default of unlimited
    db.conn.execute("UPDATE organization_quotas SET max_documents = 0 WHERE organization_id = %s", (ids["org"],))
    assert _quota_run(db, pool, database_url, 2, ids)[0] == "SUCCEEDED"  # explicit unlimited
    db.conn.execute("UPDATE organization_quotas SET max_documents = NULL WHERE organization_id = %s", (ids["org"],))
    assert _quota_run(db, pool, database_url, 5, ids)[0] == "FAILED"  # null falls back to the default
