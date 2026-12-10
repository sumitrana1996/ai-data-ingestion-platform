from typing import Any

import pytest

from ingest_worker.config import Settings
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import ConfigError
from ingest_worker.processing import build_processor_factory
from ingest_worker.s3_processor import S3Processor

from .test_runner import make_job


def settings(**env: str) -> Settings:
    return Settings(DATABASE_URL="postgresql://unused", **env)  # type: ignore[call-arg]


def test_s3_and_upload_sources_use_the_s3_processor_with_the_chosen_embedder() -> None:
    factory = build_processor_factory(settings(EMBEDDINGS_PROVIDER="fake", EMBEDDING_DIMENSIONS="32"), object())
    for source_type in ("S3", "UPLOAD"):
        job = make_job()
        job = type(job)(**{**job.__dict__, "source_type": source_type})
        processor: Any = factory(job)
        assert isinstance(processor, S3Processor) and isinstance(processor.embedder, FakeEmbedder)
        assert processor.embedder.dimensions == 32


def test_postgres_sources_use_the_postgres_processor() -> None:
    from ingest_worker.postgres_processor import PostgresProcessor

    job = make_job()
    factory = build_processor_factory(settings(EMBEDDINGS_PROVIDER="fake"), object())
    assert isinstance(factory(type(job)(**{**job.__dict__, "source_type": "POSTGRES"})), PostgresProcessor)


def test_unknown_source_types_are_a_config_error() -> None:
    factory = build_processor_factory(settings(EMBEDDINGS_PROVIDER="fake"), object())
    job = make_job()
    with pytest.raises(ConfigError):
        factory(type(job)(**{**job.__dict__, "source_type": "SALESFORCE"}))


def test_openai_provider_requires_a_key() -> None:
    with pytest.raises(ConfigError):
        build_processor_factory(settings(EMBEDDINGS_PROVIDER="openai"), object())
    build_processor_factory(settings(EMBEDDINGS_PROVIDER="openai", OPENAI_API_KEY="sk-x"), object())


def test_file_size_limit_comes_from_settings() -> None:
    processor: Any = build_processor_factory(settings(EMBEDDINGS_PROVIDER="fake", MAX_FILE_MB="5"), object())(
        make_job()
    )
    assert processor.max_file_bytes == 5 * 1024 * 1024


def test_every_processor_declares_a_connector_version() -> None:
    factory = build_processor_factory(settings(EMBEDDINGS_PROVIDER="fake"), object())
    job = make_job()
    versions = {
        t: factory(type(job)(**{**job.__dict__, "source_type": t})).connector_version  # type: ignore[attr-defined]
        for t in (
            "S3",
            "UPLOAD",
            "POSTGRES",
            "REST",
            "MYSQL",
            "NOTION",
            "CONFLUENCE",
            "GOOGLE_DRIVE",
            "SLACK",
            "GITHUB",
        )
    }
    assert versions == {
        "S3": "1.0.0",
        "UPLOAD": "1.0.0",
        "POSTGRES": "1.1.0",
        "REST": "1.0.0",
        "MYSQL": "1.0.0",
        "NOTION": "1.0.0",
        "CONFLUENCE": "1.0.0",
        "GOOGLE_DRIVE": "1.0.0",
        "SLACK": "1.0.0",
        "GITHUB": "1.0.0",
    }
