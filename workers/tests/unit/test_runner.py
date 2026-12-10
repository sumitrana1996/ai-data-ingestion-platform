"""Worker.process decides what happens to a job for every outcome. These tests use a
fake queue, so they need no database."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from typing import Any

import pytest

from ingest_worker.config import Settings
from ingest_worker.errors import AuthError, ConfigError, JobError, LeaseLostError, TransientError
from ingest_worker.processing import Counters, PlaceholderProcessor, StageReporter
from ingest_worker.queue import ClaimedJob
from ingest_worker.runner import Worker, _last_counters, _Reporter


def make_job(attempts: int = 1, max_attempts: int = 5) -> ClaimedJob:
    return ClaimedJob(
        id="job-1",
        organization_id="org-1",
        project_id="proj-1",
        pipeline_id="pipe-1",
        attempts=attempts,
        max_attempts=max_attempts,
        trigger="MANUAL",
        source_id="src-1",
        source_type="S3",
        source_config={"bucket": "b"},
        credential_id=None,
    )


class FakeQueue:
    """Records calls instead of writing to Postgres."""

    def __init__(self, *, lose_lease_on: str | None = None) -> None:
        self.calls: list[tuple[Any, ...]] = []
        self.lose_lease_on = lose_lease_on

    def _maybe_lose(self, name: str) -> None:
        if self.lose_lease_on == name:
            raise LeaseLostError("gone")

    def claim(self) -> ClaimedJob | None:
        return None

    quota_full: tuple[int, int] | None = None

    def document_quota_reached(self, job: ClaimedJob, default_limit: int) -> tuple[int, int] | None:
        return self.quota_full

    def record_connector_version(self, job: ClaimedJob, version: str) -> None:
        self.calls.append(("connector_version", version))

    def set_stage(self, job: ClaimedJob, stage: str, counters: Counters | None = None) -> None:
        self._maybe_lose("set_stage")
        self.calls.append(("set_stage", stage, counters))

    def complete(self, job: ClaimedJob, counters: Counters) -> str:
        self._maybe_lose("complete")
        status = "PARTIAL" if counters.get("failed", 0) else "SUCCEEDED"
        self.calls.append(("complete", status, counters))
        return status

    def fail(
        self,
        job: ClaimedJob,
        code: str,
        message: str,
        *,
        retry_in_seconds: float | None,
        counters: Counters | None = None,
    ) -> str:
        self._maybe_lose("fail")
        self.calls.append(("fail", code, message, retry_in_seconds, counters))
        return "QUEUED" if retry_in_seconds is not None else "FAILED"

    def pause_source(self, job: ClaimedJob, reason: str) -> None:
        self.calls.append(("pause_source", reason))

    def heartbeat(self, job: ClaimedJob) -> None:
        self.calls.append(("heartbeat",))

    def names(self) -> list[str]:
        return [c[0] for c in self.calls]


class FakePool:
    @contextlib.contextmanager
    def connection(self) -> Iterator[None]:
        yield None


class Raising:
    def __init__(self, error: Exception, counters: Counters | None = None) -> None:
        self.error = error
        self.counters = counters

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        report("EXTRACTING", self.counters)
        raise self.error


def run(processor: Any, job: ClaimedJob | None = None, queue: FakeQueue | None = None) -> FakeQueue:
    queue = queue or FakeQueue()
    settings = Settings(DATABASE_URL="postgresql://unused", WORKER_LEASE_SECONDS=60)  # type: ignore[call-arg]
    worker = Worker(settings, FakePool(), processor_factory=lambda _j: processor)  # type: ignore[arg-type]
    worker._queue = lambda _conn: queue  # type: ignore[method-assign,assignment,return-value]
    worker.process(job or make_job())
    return queue


def test_success_reports_each_stage_then_completes() -> None:
    q = run(PlaceholderProcessor())
    assert q.names() == ["connector_version", "set_stage", "set_stage", "set_stage", "complete"]
    assert q.calls[0] == ("connector_version", "1.0.0")
    assert [c[1] for c in q.calls[1:4]] == ["EXTRACTING", "NORMALIZING", "INDEXING"]
    assert q.calls[-1][1] == "SUCCEEDED"


def test_item_failures_complete_as_partial() -> None:
    class SomeFailed:
        def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
            return {"indexed": 4, "failed": 1}

    assert run(SomeFailed()).calls[-1][1] == "PARTIAL"


def test_transient_error_is_retried_with_a_delay_and_keeps_progress_counters() -> None:
    q = run(Raising(TransientError("S3 throttled", code="s3_throttled", retry_after=90), {"discovered": 7}))
    _, code, message, delay, counters = q.calls[-1]
    assert (code, message) == ("s3_throttled", "S3 throttled")
    assert delay is not None and delay >= 90
    assert counters == {"discovered": 7}


def test_config_error_fails_without_retry() -> None:
    q = run(Raising(ConfigError("Bucket not found", code="bucket_not_found")))
    assert q.calls[-1][:2] == ("fail", "bucket_not_found")
    assert q.calls[-1][3] is None


def test_full_index_fails_the_job_before_any_work_and_without_retry() -> None:
    queue = FakeQueue()
    queue.quota_full = (10, 10)
    processor = PlaceholderProcessor()
    q = run(processor, queue=queue)
    assert q.calls[-1][:2] == ("fail", "quota_exceeded")
    assert q.calls[-1][3] is None
    assert "10 indexed documents" in q.calls[-1][2]
    assert "complete" not in q.names()


def test_auth_error_fails_and_pauses_the_source() -> None:
    q = run(Raising(AuthError("Access denied")))
    assert q.names()[-2:] == ["fail", "pause_source"]
    assert q.calls[-2][3] is None
    assert q.calls[-1][1] == "Access denied"


def test_retryable_job_error_is_retried() -> None:
    q = run(Raising(JobError("flaky", code="flaky")))
    assert q.calls[-1][1] == "flaky" and q.calls[-1][3] is not None


def test_unexpected_error_is_retried_without_storing_its_message() -> None:
    q = run(Raising(RuntimeError("token=abc123")))
    _, code, message, delay, _ = q.calls[-1]
    assert code == "internal_error"
    assert "abc123" not in message and "RuntimeError" in message
    assert delay is not None


def test_lost_lease_stops_quietly_without_writing_a_result() -> None:
    q = run(PlaceholderProcessor(), queue=FakeQueue(lose_lease_on="set_stage"))
    assert "complete" not in q.names() and "fail" not in q.names()


def test_lost_lease_while_failing_is_tolerated() -> None:
    q = run(Raising(TransientError("x")), queue=FakeQueue(lose_lease_on="fail"))
    assert "fail" not in q.names()


def test_job_past_max_attempts_fails_without_running() -> None:
    class MustNotRun:
        def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
            raise AssertionError("processor should not run")

    q = run(MustNotRun(), job=make_job(attempts=6, max_attempts=5))
    assert q.calls == [("fail", "attempts_exhausted", "Job stopped after repeated worker failures", None, None)]


def test_reporter_remembers_the_latest_counters() -> None:
    q = FakeQueue()
    r = _Reporter(q, make_job())  # type: ignore[arg-type]
    r("EXTRACTING", {"discovered": 1})
    r("NORMALIZING")
    assert r.counters == {"discovered": 1}
    assert q.calls[1] == ("set_stage", "NORMALIZING", None)


@pytest.mark.parametrize(
    ("final", "reported", "expected"),
    [({"a": 1}, {"b": 2}, {"a": 1}), (None, {"b": 2}, {"b": 2}), (None, None, None)],
)
def test_last_counters_prefers_final_then_reported(
    final: Counters | None, reported: Counters | None, expected: Counters | None
) -> None:
    reporter = None
    if reported is not None:
        reporter = _Reporter(FakeQueue(), make_job())  # type: ignore[arg-type]
        reporter.counters = reported
    assert _last_counters(reporter, final) == expected
