from __future__ import annotations

import threading
from typing import Any

import structlog
from psycopg_pool import ConnectionPool

from .backoff import retry_delay
from .config import Settings
from .errors import AuthError, ConfigError, JobError, LeaseLostError, TransientError
from .processing import Counters, ProcessorFactory, default_processor_factory
from .queue import ClaimedJob, JobQueue, enqueue_due_schedules

log = structlog.get_logger()


class Worker:
    """Runs jobs from the Postgres queue. Many workers can run side by side."""

    def __init__(
        self,
        settings: Settings,
        pool: ConnectionPool[Any],
        processor_factory: ProcessorFactory = default_processor_factory,
    ) -> None:
        self.settings = settings
        self.pool = pool
        self.processor_factory = processor_factory

    def _queue(self, conn: Any) -> JobQueue:
        return JobQueue(conn, self.settings.worker_id, self.settings.lease_seconds)

    def run_once(self) -> ClaimedJob | None:
        """Claims and fully processes one job. Returns it, or None when the queue is empty."""
        with self.pool.connection() as conn:
            job = self._queue(conn).claim()
        if job is not None:
            self.process(job)
        return job

    def process(self, job: ClaimedJob) -> None:
        bound = log.bind(job_id=job.id, organization_id=job.organization_id, attempt=job.attempts)
        with self.pool.connection() as conn:
            queue = self._queue(conn)
            if job.attempts > job.max_attempts:
                # Reclaimed after repeated crashes: stop instead of looping forever.
                queue.fail(
                    job,
                    "attempts_exhausted",
                    "Job stopped after repeated worker failures",
                    retry_in_seconds=None,
                )
                bound.warning("job.attempts_exhausted")
                return

            if job.trigger == "TEST":
                self._process_test(queue, job, bound)
                return

            stop = threading.Event()
            heartbeat = threading.Thread(target=self._heartbeat, args=(job, stop), daemon=True)
            heartbeat.start()
            counters: Counters | None = None
            reporter: _Reporter | None = None
            try:
                bound.info("job.started", source_type=job.source_type, trigger=job.trigger)

                full = queue.document_quota_reached(job, self.settings.quota_max_documents)
                if full:
                    raise ConfigError(
                        f"This organization has reached its limit of {full[0]} indexed documents ({full[1]} used)."
                        " Delete documents or sources, or ask for a higher limit.",
                        code="quota_exceeded",
                    )
                reporter = _Reporter(queue, job)
                processor = self.processor_factory(job)
                queue.record_connector_version(job, getattr(processor, "connector_version", "unknown"))
                counters = processor.run(job, reporter)
                status = queue.complete(job, counters)
                bound.info("job.finished", status=status, counters=counters)
            except LeaseLostError:
                bound.info("job.lease_lost")
            except AuthError as err:
                self._safe_fail(queue, job, err.code, str(err), None, _last_counters(reporter, counters))
                queue.pause_source(job, str(err))
                bound.warning("job.failed", code=err.code, paused_source=True)
            except TransientError as err:
                delay = retry_delay(job.attempts, err.retry_after)
                status = self._safe_fail(queue, job, err.code, str(err), delay, _last_counters(reporter, counters))
                bound.warning("job.transient_error", code=err.code, next_status=status, retry_in=round(delay, 1))
            except JobError as err:
                next_delay = retry_delay(job.attempts) if err.retryable else None
                status = self._safe_fail(queue, job, err.code, str(err), next_delay, _last_counters(reporter, counters))
                bound.warning("job.failed", code=err.code, next_status=status)
            except Exception as err:
                # Unknown errors may be bugs and may carry sensitive text: log in full,
                # store only the type, and retry with backoff.
                bound.exception("job.unexpected_error")
                message = f"Unexpected worker error ({type(err).__name__})"
                self._safe_fail(
                    queue, job, "internal_error", message, retry_delay(job.attempts), _last_counters(reporter, counters)
                )
            finally:
                stop.set()
                heartbeat.join(timeout=5)

    def _process_test(self, queue: JobQueue, job: ClaimedJob, bound: Any) -> None:
        """Checks that a source can be reached and read, without changing the source or its index.

        Unlike a sync, a failed test is final (no retries) and never pauses the source, so the user
        sees the problem right away and can fix the configuration and test again.
        """
        try:
            processor = self.processor_factory(job)
            queue.record_connector_version(job, getattr(processor, "connector_version", "unknown"))
            counters = processor.test(job)
            queue.complete(job, counters)
            bound.info("job.test_passed", counters=counters)
        except LeaseLostError:
            bound.info("job.lease_lost")
        except JobError as err:
            self._safe_fail(queue, job, err.code, str(err), None, None)
            bound.info("job.test_failed", code=err.code)
        except Exception as err:
            bound.exception("job.test_unexpected_error")
            self._safe_fail(queue, job, "internal_error", f"Unexpected worker error ({type(err).__name__})", None, None)

    @staticmethod
    def _safe_fail(
        queue: JobQueue,
        job: ClaimedJob,
        code: str,
        message: str,
        delay: float | None,
        counters: Counters | None,
    ) -> str:
        try:
            return queue.fail(job, code, message, retry_in_seconds=delay, counters=counters)
        except LeaseLostError:
            return "LEASE_LOST"

    def _heartbeat(self, job: ClaimedJob, stop: threading.Event) -> None:
        interval = self.settings.lease_seconds / 3
        while not stop.wait(interval):
            try:
                with self.pool.connection() as conn:
                    self._queue(conn).heartbeat(job)
            except LeaseLostError:
                return
            except Exception:
                log.exception("job.heartbeat_failed", job_id=job.id)

    def serve(self, shutdown: threading.Event) -> None:
        """Runs job loops and the scheduler until shutdown is set, then finishes current jobs."""
        threads = [
            threading.Thread(target=self._job_loop, args=(shutdown,), name=f"jobs-{i}")
            for i in range(self.settings.concurrency)
        ]
        threads.append(threading.Thread(target=self._scheduler_loop, args=(shutdown,), name="scheduler"))
        for t in threads:
            t.start()
        log.info("worker.started", worker_id=self.settings.worker_id, concurrency=self.settings.concurrency)
        for t in threads:
            t.join()
        log.info("worker.stopped")

    def _job_loop(self, shutdown: threading.Event) -> None:
        while not shutdown.is_set():
            try:
                if self.run_once() is None:
                    shutdown.wait(self.settings.poll_interval_seconds)
            except Exception:
                log.exception("worker.loop_error")
                shutdown.wait(self.settings.poll_interval_seconds)

    def _scheduler_loop(self, shutdown: threading.Event) -> None:
        while not shutdown.is_set():
            try:
                with self.pool.connection() as conn:
                    created = enqueue_due_schedules(conn)
                if created:
                    log.info("scheduler.enqueued", jobs=created)
            except Exception:
                log.exception("scheduler.error")
            shutdown.wait(self.settings.scheduler_interval_seconds)


class _Reporter:
    """Passed to processors as their StageReporter; remembers the latest counters."""

    def __init__(self, queue: JobQueue, job: ClaimedJob) -> None:
        self.queue = queue
        self.job = job
        self.counters: Counters | None = None

    def __call__(self, stage: str, counters: Counters | None = None) -> None:
        if counters is not None:
            self.counters = counters
        self.queue.set_stage(self.job, stage, counters)


def _last_counters(reporter: _Reporter | None, final: Counters | None) -> Counters | None:
    return final if final is not None else (reporter.counters if reporter else None)
