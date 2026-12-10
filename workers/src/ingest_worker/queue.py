"""Postgres-backed job queue.

Postgres is the only durable record of job state. Workers claim jobs with
FOR UPDATE SKIP LOCKED and hold a time-limited lease that they renew while
working. If a worker dies, its lease expires and another worker reclaims the
job. Every write after the claim is conditional on still holding the lease, so
a cancelled or reclaimed job is never overwritten by a stale worker.

Table and column names come from apps/api/prisma/schema.prisma.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from psycopg import Connection
from psycopg.rows import dict_row

from .errors import LeaseLostError

ACTIVE = ("QUEUED", "RUNNING", "EXTRACTING", "NORMALIZING", "INDEXING")
IN_PROGRESS = ("RUNNING", "EXTRACTING", "NORMALIZING", "INDEXING")
STAGES = ("EXTRACTING", "NORMALIZING", "INDEXING")
FINAL = ("SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED")


@dataclass(frozen=True)
class ClaimedJob:
    id: str
    organization_id: str
    project_id: str
    pipeline_id: str
    attempts: int
    max_attempts: int
    trigger: str
    source_id: str
    source_type: str
    source_config: dict[str, Any]
    credential_id: str | None
    pipeline_config: dict[str, Any] = field(default_factory=dict)


_CLAIM_SQL = """
WITH next AS (
    SELECT id FROM ingestion_jobs
    WHERE (status = 'QUEUED' AND run_after <= now())
       OR (status = ANY(%(in_progress)s::job_status[]) AND lease_until < now())
    ORDER BY run_after, created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
)
UPDATE ingestion_jobs j
SET status = 'RUNNING',
    attempts = j.attempts + 1,
    lease_owner = %(worker)s,
    lease_until = now() + make_interval(secs => %(lease)s),
    started_at = COALESCE(j.started_at, now()),
    error_code = NULL,
    error_message = NULL,
    updated_at = now()
FROM next
WHERE j.id = next.id
RETURNING j.id, j.organization_id, j.project_id, j.pipeline_id, j.attempts, j.max_attempts, j.trigger
"""


class JobQueue:
    def __init__(self, conn: Connection[Any], worker_id: str, lease_seconds: int) -> None:
        self.conn = conn
        self.worker_id = worker_id
        self.lease_seconds = lease_seconds

    def claim(self) -> ClaimedJob | None:
        """Takes the next due job, or reclaims one whose worker stopped renewing its lease."""
        with self.conn.transaction(), self.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                _CLAIM_SQL,
                {"worker": self.worker_id, "lease": self.lease_seconds, "in_progress": list(IN_PROGRESS)},
            )
            row = cur.fetchone()
            if row is None:
                return None
            cur.execute(
                """
                SELECT s.id AS source_id, s.type::text AS source_type, s.config AS source_config,
                       s.credential_id, p.config AS pipeline_config
                FROM pipelines p JOIN data_sources s ON s.id = p.source_id
                WHERE p.id = %s AND s.organization_id = %s
                """,
                (row["pipeline_id"], row["organization_id"]),
            )
            ctx = cur.fetchone()
            if ctx is None:  # pragma: no cover - foreign keys make this unreachable
                raise LeaseLostError(f"Pipeline {row['pipeline_id']} disappeared")
            cur.execute(
                """
                INSERT INTO job_attempts (id, organization_id, job_id, attempt_no, worker_id, stage)
                VALUES (gen_random_uuid(), %s, %s, %s, %s, 'RUNNING')
                ON CONFLICT (job_id, attempt_no) DO NOTHING
                """,
                (row["organization_id"], row["id"], row["attempts"], self.worker_id),
            )
        return ClaimedJob(
            id=str(row["id"]),
            organization_id=str(row["organization_id"]),
            project_id=str(row["project_id"]),
            pipeline_id=str(row["pipeline_id"]),
            attempts=row["attempts"],
            max_attempts=row["max_attempts"],
            trigger=str(row["trigger"]),
            source_id=str(ctx["source_id"]),
            source_type=ctx["source_type"],
            source_config=ctx["source_config"] or {},
            credential_id=str(ctx["credential_id"]) if ctx["credential_id"] else None,
            pipeline_config=ctx["pipeline_config"] or {},
        )

    def _update_held(self, job: ClaimedJob, sql: str, params: dict[str, Any]) -> None:
        """Runs an UPDATE that only applies while this worker still holds the job."""
        params = {**params, "id": job.id, "worker": self.worker_id, "in_progress": list(IN_PROGRESS)}
        with self.conn.transaction(), self.conn.cursor() as cur:
            cur.execute(
                sql + " WHERE id = %(id)s AND lease_owner = %(worker)s AND status = ANY(%(in_progress)s::job_status[])",
                params,
            )
            if cur.rowcount != 1:
                raise LeaseLostError(f"Lost lease on job {job.id} (cancelled or reclaimed)")
            if "attempt_stage" in params:
                cur.execute(
                    "UPDATE job_attempts SET stage = %s WHERE job_id = %s AND attempt_no = %s",
                    (params["attempt_stage"], job.id, job.attempts),
                )

    def heartbeat(self, job: ClaimedJob) -> None:
        self._update_held(
            job,
            "UPDATE ingestion_jobs SET lease_until = now() + make_interval(secs => %(lease)s), updated_at = now()",
            {"lease": self.lease_seconds},
        )

    def record_connector_version(self, job: ClaimedJob, version: str) -> None:
        self._update_held(
            job,
            "UPDATE ingestion_jobs SET connector_version = %(version)s, updated_at = now()",
            {"version": version},
        )

    def document_quota_reached(self, job: ClaimedJob, default_limit: int) -> tuple[int, int] | None:
        """Returns (limit, used) when the organization's index is full, else None.

        The limit is the organization's own override if it has one, else `default_limit`; 0 means unlimited.
        """
        row = self.conn.execute(
            "SELECT max_documents FROM organization_quotas WHERE organization_id = %s", (job.organization_id,)
        ).fetchone()
        limit = default_limit if row is None or row[0] is None else int(row[0])
        if limit == 0:
            return None
        used = self.conn.execute(
            "SELECT count(*) FROM documents WHERE organization_id = %s AND status = 'ACTIVE'", (job.organization_id,)
        ).fetchone()
        count = int(used[0]) if used else 0
        return (limit, count) if count >= limit else None

    def set_stage(self, job: ClaimedJob, stage: str, counters: dict[str, int] | None = None) -> None:
        if stage not in STAGES:
            raise ValueError(f"Unknown stage {stage}")
        self._update_held(
            job,
            "UPDATE ingestion_jobs SET status = %(stage)s::job_status,"
            " counters = COALESCE(%(counters)s::jsonb, counters), updated_at = now()",
            {"stage": stage, "attempt_stage": stage, "counters": _json(counters)},
        )

    def complete(self, job: ClaimedJob, counters: dict[str, int]) -> str:
        """Finishes the job: PARTIAL when any item failed, otherwise SUCCEEDED."""
        status = "PARTIAL" if counters.get("failed", 0) > 0 else "SUCCEEDED"
        self._finish(job, status, counters=counters)
        return status

    def fail(
        self,
        job: ClaimedJob,
        code: str,
        message: str,
        *,
        retry_in_seconds: float | None,
        counters: dict[str, int] | None = None,
    ) -> str:
        """Re-queues the job after a delay, or fails it for good when retry_in_seconds is None."""
        message = message[:2000]
        if retry_in_seconds is not None and job.attempts < job.max_attempts:
            self._update_held(
                job,
                "UPDATE ingestion_jobs SET status = 'QUEUED', lease_owner = NULL, lease_until = NULL,"
                " run_after = now() + make_interval(secs => %(delay)s),"
                " error_code = %(code)s, error_message = %(message)s,"
                " counters = COALESCE(%(counters)s::jsonb, counters), updated_at = now()",
                {"delay": retry_in_seconds, "code": code, "message": message, "counters": _json(counters)},
            )
            self._end_attempt(job, code, message)
            return "QUEUED"
        self._finish(job, "FAILED", code=code, message=message, counters=counters)
        return "FAILED"

    def _finish(
        self,
        job: ClaimedJob,
        status: str,
        *,
        code: str | None = None,
        message: str | None = None,
        counters: dict[str, int] | None = None,
    ) -> None:
        self._update_held(
            job,
            "UPDATE ingestion_jobs SET status = %(status)s::job_status, lease_owner = NULL, lease_until = NULL,"
            " finished_at = now(), error_code = %(code)s, error_message = %(message)s,"
            " counters = COALESCE(%(counters)s::jsonb, counters), updated_at = now()",
            {"status": status, "code": code, "message": message, "counters": _json(counters)},
        )
        self._end_attempt(job, code, message)

    def _end_attempt(self, job: ClaimedJob, code: str | None, message: str | None) -> None:
        with self.conn.transaction(), self.conn.cursor() as cur:
            cur.execute(
                "UPDATE job_attempts SET ended_at = now(), error_code = %s, error_message = %s"
                " WHERE job_id = %s AND attempt_no = %s",
                (code, message, job.id, job.attempts),
            )

    def is_cancelled(self, job: ClaimedJob) -> bool:
        with self.conn.cursor() as cur:
            cur.execute("SELECT status::text FROM ingestion_jobs WHERE id = %s", (job.id,))
            row = cur.fetchone()
            return row is None or row[0] == "CANCELLED"

    def pause_source(self, job: ClaimedJob, reason: str) -> None:
        """Stops scheduled syncs until a user fixes the source (for example, rotates credentials)."""
        with self.conn.transaction(), self.conn.cursor() as cur:
            cur.execute(
                "UPDATE data_sources SET status = 'PAUSED', status_reason = %s, updated_at = now()"
                " WHERE id = %s AND organization_id = %s",
                (reason[:500], job.source_id, job.organization_id),
            )


def enqueue_due_schedules(conn: Connection[Any], now: datetime | None = None) -> int:
    """Creates jobs for scheduled pipelines that are due. Safe to run from many workers at once.

    Missed runs (for example after an outage) are coalesced into one job, and a
    pipeline that still has an unfinished job is skipped rather than stacking a backlog.
    """
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """
            WITH due AS (
                SELECT p.id, p.organization_id, s.project_id, p.schedule_minutes
                FROM pipelines p JOIN data_sources s ON s.id = p.source_id
                WHERE p.schedule_minutes IS NOT NULL
                  AND p.next_run_at <= COALESCE(%(now)s, now())
                  AND s.status = 'ACTIVE'
                FOR UPDATE OF p SKIP LOCKED
            ),
            advanced AS (
                UPDATE pipelines p
                SET next_run_at = COALESCE(%(now)s, now()) + make_interval(mins => due.schedule_minutes),
                    updated_at = now()
                FROM due WHERE p.id = due.id
                RETURNING due.id, due.organization_id, due.project_id
            )
            INSERT INTO ingestion_jobs
                (id, organization_id, project_id, pipeline_id, status, trigger, idempotency_key, updated_at)
            SELECT gen_random_uuid(), a.organization_id, a.project_id, a.id, 'QUEUED', 'SCHEDULE',
                   a.organization_id || ':schedule:' || a.id || ':' || gen_random_uuid(), now()
            FROM advanced a
            ON CONFLICT (pipeline_id)
                WHERE status IN ('QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING')
                DO NOTHING
            """,
            {"now": now},
        )
        return cur.rowcount


def _json(value: dict[str, int] | None) -> str | None:
    return None if value is None else json.dumps(value)
