"""Processors turn a claimed job into indexed content.

Step 2 ships the contract and a placeholder. Step 3 adds the upload and S3
processors (list changes, parse with Docling, chunk, embed, upsert by stable
chunk ID) behind this same interface.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Protocol

from .errors import ConfigError
from .queue import ClaimedJob

Counters = dict[str, int]


class StageReporter(Protocol):
    """Lets a processor report progress. Raises LeaseLostError if the job was cancelled."""

    def __call__(self, stage: str, counters: Counters | None = None) -> None: ...


class Processor(Protocol):
    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        """Processes the job and returns final counters. Must be idempotent: a job can be
        replayed after a crash, so writes upsert by stable IDs and checkpoints are saved
        only after the index is durable."""
        ...

    def test(self, job: ClaimedJob) -> Counters:
        """Checks that the source is reachable and readable with the saved configuration, without
        indexing anything. Raises the same job errors a sync would. Returns small numeric facts."""
        ...


class PlaceholderProcessor:
    """Walks the stages without touching any data. Replaced per source type in step 3."""

    #: Bump when behaviour changes in a way that affects how saved configuration is interpreted.
    connector_version = "1.0.0"

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        counters: Counters = {"discovered": 0, "processed": 0, "indexed": 0, "skipped": 0, "failed": 0}
        report("EXTRACTING", counters)
        report("NORMALIZING", counters)
        report("INDEXING", counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        return {"ok": 1}


ProcessorFactory = Callable[[ClaimedJob], Processor]


def default_processor_factory(job: ClaimedJob) -> Processor:
    return PlaceholderProcessor()


def build_processor_factory(settings: Any, pool: Any) -> ProcessorFactory:
    """Chooses the processor for a job's source type. Uploads are stored in S3 by the API, so both
    source types are handled by the S3 processor."""
    from .confluence_processor import ConfluenceProcessor
    from .drive_processor import DriveProcessor
    from .embeddings import Embedder, FakeEmbedder, OpenAIEmbedder
    from .github_processor import GithubProcessor
    from .mysql_processor import MysqlProcessor
    from .notion_processor import NotionProcessor
    from .postgres_processor import PostgresProcessor
    from .rest_processor import RestProcessor
    from .s3_processor import S3Processor
    from .slack_processor import SlackProcessor

    embedder: Embedder
    if settings.embeddings_provider == "fake":
        embedder = FakeEmbedder(settings.embedding_dimensions)
    else:
        embedder = OpenAIEmbedder(settings.openai_api_key, settings.embedding_model, settings.embedding_dimensions)
    s3 = S3Processor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        max_file_bytes=settings.max_file_mb * 1024 * 1024,
    )

    postgres = PostgresProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    rest = RestProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    mysql = MysqlProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    notion = NotionProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    confluence = ConfluenceProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    drive = DriveProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    slack = SlackProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    github = GithubProcessor(
        pool,
        embedder,
        encryption_key=settings.credentials_encryption_key,
        allow_private_hosts=settings.allow_private_hosts,
    )

    def factory(job: ClaimedJob) -> Processor:
        if job.source_type in ("S3", "UPLOAD"):
            return s3
        if job.source_type == "POSTGRES":
            return postgres
        if job.source_type == "NOTION":
            return notion
        if job.source_type == "CONFLUENCE":
            return confluence
        if job.source_type == "GOOGLE_DRIVE":
            return drive
        if job.source_type == "SLACK":
            return slack
        if job.source_type == "GITHUB":
            return github
        if job.source_type == "MYSQL":
            return mysql
        if job.source_type == "REST":
            return rest
        raise ConfigError(f"Unsupported source type {job.source_type}", code="unsupported_source_type")

    return factory
