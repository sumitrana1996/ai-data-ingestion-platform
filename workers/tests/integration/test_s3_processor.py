"""S3 sync end to end against a simulated S3 (moto) and real Postgres."""

from __future__ import annotations

import base64
import json
import os
import uuid
from collections.abc import Iterator
from typing import Any

import boto3
import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from moto import mock_aws
from psycopg_pool import ConnectionPool

from ingest_worker.config import Settings
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, LeaseLostError
from ingest_worker.indexer import Indexer, Scope
from ingest_worker.queue import ClaimedJob
from ingest_worker.runner import Worker
from ingest_worker.s3_processor import S3Processor

from ..conftest import Factory

BUCKET = "acme-docs"
KEY_B64 = base64.b64encode(bytes(range(32))).decode()


@pytest.fixture
def s3() -> Iterator[Any]:
    with mock_aws():
        os.environ.update(AWS_ACCESS_KEY_ID="test", AWS_SECRET_ACCESS_KEY="test", AWS_DEFAULT_REGION="us-east-1")
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket=BUCKET)
        yield client


def encrypt(plaintext: str, key_b64: str = KEY_B64) -> str:
    iv = bytes(12)
    sealed = AESGCM(base64.b64decode(key_b64)).encrypt(iv, plaintext.encode(), None)
    b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()  # noqa: E731
    return f"v1.{b64(iv)}.{b64(sealed[-16:])}.{b64(sealed[:-16])}"


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], s3: Any) -> None:
        self.db, self.pool, self.s3 = db, pool, s3
        ids = db.pipeline()
        self.scope = Scope(ids["org"], ids["project"], ids["source"])
        self.ids = ids
        self.embedder = FakeEmbedder(16)
        self.processor = S3Processor(
            pool, self.embedder, encryption_key=KEY_B64, client_factory=lambda **_kw: s3, max_file_bytes=2000
        )

    def job(self, prefix: str = "hr/", credential_id: str | None = None, bucket: str = BUCKET) -> ClaimedJob:
        return ClaimedJob(
            id=str(uuid.uuid4()),  # the processor only uses the ID for idempotency keys
            organization_id=self.ids["org"],
            project_id=self.ids["project"],
            pipeline_id=self.ids["pipeline"],
            attempts=1,
            max_attempts=5,
            trigger="MANUAL",
            source_id=self.ids["source"],
            source_type="S3",
            source_config={"bucket": bucket, "prefix": prefix, "region": "us-east-1"},
            credential_id=credential_id,
        )

    def sync(self, **kwargs: Any) -> dict[str, int]:
        return self.processor.run(self.job(**kwargs), lambda _stage, _counters=None: None)

    def put(self, key: str, body: bytes | str) -> None:
        self.s3.put_object(Bucket=BUCKET, Key=key, Body=body if isinstance(body, bytes) else body.encode())

    def searchable(self) -> dict[str, str]:
        rows = self.db.conn.execute(
            "SELECT d.external_id, string_agg(c.content, ' ' ORDER BY c.ordinal) FROM documents d"
            " JOIN chunks c ON c.document_version_id = d.active_version_id"
            " WHERE d.organization_id = %s GROUP BY d.external_id",
            (self.ids["org"],),
        ).fetchall()
        return dict(rows)


@pytest.fixture
def env(db: Factory, pool: ConnectionPool[Any], s3: Any) -> Env:
    return Env(db, pool, s3)


def test_first_sync_indexes_supported_files_and_skips_folders(env: Env) -> None:
    env.put("hr/", b"")  # a console-created "folder" marker
    env.put("hr/leave.txt", "Employees get 25 days of leave.")
    env.put("hr/policy.md", "# Policy\n\nExpenses need receipts.")
    env.put("hr/page.html", "<h1>Benefits</h1><p>Health cover included.</p>")
    env.put("other/ignored.txt", "not under the prefix")
    counters = env.sync()
    assert counters == {"discovered": 3, "skipped": 0, "indexed": 3, "deleted": 0, "failed": 0, "chunks": 3}
    assert set(env.searchable()) == {"hr/leave.txt", "hr/policy.md", "hr/page.html"}


def test_unchanged_files_are_skipped_on_the_next_sync(env: Env) -> None:
    env.put("hr/a.txt", "stable content")
    env.sync()
    again = env.sync()
    assert (again["skipped"], again["indexed"]) == (1, 0)
    row = env.db.conn.execute("SELECT count(*) FROM document_versions").fetchone()
    assert row == (1,)


def test_changed_files_get_a_new_version(env: Env) -> None:
    env.put("hr/a.txt", "version one text")
    env.sync()
    env.put("hr/a.txt", "version two text, longer")
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"]) == (1, 0)
    assert env.searchable() == {"hr/a.txt": "version two text, longer"}


def test_files_removed_from_the_bucket_leave_the_index(env: Env) -> None:
    env.put("hr/keep.txt", "keep me")
    env.put("hr/gone.txt", "delete me")
    env.sync()
    env.s3.delete_object(Bucket=BUCKET, Key="hr/gone.txt")
    counters = env.sync()
    assert counters["deleted"] == 1
    assert set(env.searchable()) == {"hr/keep.txt"}


def test_one_bad_file_does_not_stop_the_others(env: Env) -> None:
    env.put("hr/good.txt", "good file")
    env.put("hr/bad.pdf", b"%PDF-1.4 not a pdf")
    env.put("hr/image.png", b"\x89PNG")
    env.put("hr/big.txt", "x" * 3000)  # over the 2000-byte test limit
    counters = env.sync()
    assert (counters["indexed"], counters["failed"]) == (1, 3)
    assert set(env.searchable()) == {"hr/good.txt"}


def test_changing_the_embedding_model_reindexes_everything(env: Env) -> None:
    env.put("hr/a.txt", "some text")
    env.sync()
    env.processor.embedder = FakeEmbedder(32)
    env.processor.embedder.model_id = "fake/other-model"  # type: ignore[misc]
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"]) == (1, 0)
    models = env.db.conn.execute("SELECT DISTINCT model_id FROM embeddings").fetchall()
    assert models == [("fake/other-model",)]  # old version's vectors were dropped with its chunks


def test_progress_checkpoint_and_usage_are_recorded_once(env: Env) -> None:
    env.put("hr/a.txt", "usage test")
    job = env.job()
    report = lambda _s, _c=None: None  # noqa: E731
    env.processor.run(job, report)
    env.processor.run(job, report)  # a replay of the same job
    usage = dict(env.db.conn.execute("SELECT metric, sum(quantity)::int FROM usage_records GROUP BY metric").fetchall())
    assert usage == {"documents_indexed": 1, "chunks_indexed": 1}
    state = env.db.conn.execute("SELECT resource_key, checkpoint FROM source_sync_states").fetchone()
    assert state == ("hr/", {"objects": 1})


def test_credentials_are_decrypted_and_wrong_key_is_a_config_error(env: Env) -> None:
    secret = json.dumps({"access_key_id": "AKIA", "secret_access_key": "shh"})
    cred = env.db.conn.execute(
        "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
        " VALUES (gen_random_uuid(), %s, 's3', %s, now()) RETURNING id::text",
        (env.ids["org"], encrypt(secret)),
    ).fetchone()
    assert cred is not None
    seen: dict[str, Any] = {}

    def factory(**kwargs: Any) -> Any:
        seen.update(kwargs)
        return env.s3

    env.processor.client_factory = factory
    env.put("hr/a.txt", "hello")
    env.sync(credential_id=cred[0])
    assert (seen["aws_access_key_id"], seen["aws_secret_access_key"]) == ("AKIA", "shh")

    env.processor.encryption_key = base64.b64encode(bytes(32)).decode()
    with pytest.raises(ConfigError) as err:
        env.sync(credential_id=cred[0])
    assert err.value.code == "credential_unreadable"
    assert "shh" not in str(err.value)


def test_missing_credentials_are_an_auth_error(env: Env) -> None:
    with pytest.raises(AuthError):
        env.sync(credential_id="00000000-0000-0000-0000-000000000000")


def test_missing_bucket_is_a_config_error(env: Env) -> None:
    with pytest.raises(ConfigError) as err:
        env.sync(bucket="does-not-exist")
    assert err.value.code == "s3_bucket_not_found"


def test_cancellation_between_files_stops_the_sync(env: Env) -> None:
    for i in range(3):
        env.put(f"hr/{i}.txt", f"file number {i}")
    calls = 0

    def report(stage: str, counters: Any = None) -> None:
        nonlocal calls
        calls += 1
        if calls >= 4:
            raise LeaseLostError("cancelled")

    with pytest.raises(LeaseLostError):
        env.processor.run(env.job(), report)
    assert len(env.searchable()) < 3


def test_tenants_sharing_a_bucket_layout_stay_separate(env: Env, db: Factory) -> None:
    env.put("hr/a.txt", "tenant one text")
    env.sync()
    other = Env(db, env.pool, env.s3)
    other.sync()  # same bucket and prefix, different organization and source
    indexer = Indexer(db.conn)
    assert indexer.active_external_ids(env.scope) == {"hr/a.txt"}
    assert indexer.active_external_ids(other.scope) == {"hr/a.txt"}
    assert env.searchable() == {"hr/a.txt": "tenant one text"}


def test_worker_runs_an_s3_job_to_partial_when_a_file_fails(
    env: Env, settings: Settings, pool: ConnectionPool[Any], db: Factory
) -> None:
    env.put("hr/good.txt", "good")
    env.put("hr/bad.docx", b"PK garbage")
    db.conn.execute(
        "UPDATE data_sources SET config = %s::jsonb WHERE id = %s",
        (json.dumps({"bucket": BUCKET, "prefix": "hr/", "region": "us-east-1"}), env.ids["source"]),
    )
    job_id = db.job(env.ids)
    Worker(settings, pool, processor_factory=lambda _job: env.processor).run_once()
    row = db.get_job(job_id)
    assert row["status"] == "PARTIAL"
    assert (row["counters"]["indexed"], row["counters"]["failed"]) == (1, 1)


def test_connection_test_reports_reachability_without_indexing(env: Env) -> None:
    env.put("hr/a.txt", "hello")
    job = env.job()
    assert env.processor.test(job) == {"ok": 1, "has_objects": 1}
    assert env.searchable() == {}  # nothing was indexed
    assert env.processor.test(env.job(prefix="nothing-here/")) == {"ok": 1, "has_objects": 0}


def test_connection_test_fails_clearly_for_a_missing_bucket(env: Env) -> None:
    with pytest.raises(ConfigError):
        env.processor.test(env.job(bucket="no-such-bucket"))
