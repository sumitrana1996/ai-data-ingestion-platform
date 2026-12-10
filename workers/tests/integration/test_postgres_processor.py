"""Postgres sync end to end: the test database doubles as the customer's database."""

from __future__ import annotations

import base64
import json
import uuid
from collections.abc import Iterator
from typing import Any
from urllib.parse import urlparse

import psycopg
import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError
from ingest_worker.indexer import Scope
from ingest_worker.postgres_processor import PostgresConfig, PostgresProcessor
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt


@pytest.fixture
def source_table(database_url: str) -> Iterator[psycopg.Connection[Any]]:
    with psycopg.connect(database_url, autocommit=True) as conn:
        conn.execute("DROP TABLE IF EXISTS kb_articles")
        conn.execute("CREATE TABLE kb_articles (id int PRIMARY KEY, title text, body text, notes text)")
        yield conn
        conn.execute("DROP TABLE IF EXISTS kb_articles")


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], database_url: str) -> None:
        self.db, self.pool = db, pool
        ids = db.pipeline()
        self.ids = ids
        self.scope = Scope(ids["org"], ids["project"], ids["source"])
        u = urlparse(database_url)
        self.config: dict[str, Any] = {
            "host": u.hostname,
            "port": u.port or 5432,
            "database": u.path.lstrip("/"),
            "table": "kb_articles",
            "id_column": "id",
            "text_columns": ["body", "notes"],
            "title_column": "title",
            "sslmode": "disable",
        }
        self.credential_id = self.credential({"username": u.username, "password": u.password})
        self.embedder = FakeEmbedder(16)
        self.processor = PostgresProcessor(pool, self.embedder, encryption_key=KEY_B64, allow_private_hosts=True)

    def credential(self, secret: dict[str, Any], key: str = KEY_B64) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'postgres', %s, now())",
            (cid, self.ids["org"], encrypt(json.dumps(secret), key)),
        )
        return cid

    def sync(self, config: dict[str, Any] | None = None, credential_id: str | None = "default") -> dict[str, int]:
        job = ClaimedJob(
            id=str(uuid.uuid4()),
            organization_id=self.ids["org"],
            project_id=self.ids["project"],
            pipeline_id=self.ids["pipeline"],
            attempts=1,
            max_attempts=5,
            trigger="MANUAL",
            source_id=self.ids["source"],
            source_type="POSTGRES",
            source_config=config or self.config,
            credential_id=self.credential_id if credential_id == "default" else credential_id,
        )
        return self.processor.run(job, lambda _s, _c=None: None)

    def searchable(self) -> dict[str, str]:
        rows = self.db.conn.execute(
            "SELECT external_id, title FROM documents WHERE source_id = %s AND status = 'ACTIVE'", (self.ids["source"],)
        ).fetchall()
        return {r[0]: r[1] for r in rows}


@pytest.fixture
def env(db: Factory, pool: ConnectionPool[Any], database_url: str, source_table: Any) -> Env:
    return Env(db, pool, database_url)


def insert(conn: psycopg.Connection[Any], rows: list[tuple[int, str | None, str | None, str | None]]) -> None:
    for r in rows:
        conn.execute("INSERT INTO kb_articles VALUES (%s, %s, %s, %s)", r)


def test_each_row_becomes_a_searchable_document(env: Env, source_table: Any) -> None:
    insert(
        source_table,
        [
            (1, "Refunds", "Refunds within 30 days.", "Original payment method."),
            (2, "Parking", "Closes at 9 pm.", None),
        ],
    )
    counters = env.sync()
    assert counters["discovered"] == 2 and counters["indexed"] == 2 and counters["chunks"] >= 2
    assert env.searchable() == {"1": "Refunds", "2": "Parking"}


def test_second_run_skips_unchanged_rows_and_reindexes_changed_ones(env: Env, source_table: Any) -> None:
    insert(source_table, [(1, "A", "alpha text", None), (2, "B", "beta text", None)])
    env.sync()
    source_table.execute("UPDATE kb_articles SET body = 'beta text changed' WHERE id = 2")
    counters = env.sync()
    assert (counters["skipped"], counters["indexed"]) == (1, 1)


def test_deleted_and_emptied_rows_disappear_from_search(env: Env, source_table: Any) -> None:
    insert(source_table, [(1, "A", "alpha", None), (2, "B", "beta", None), (3, "C", "gamma", None)])
    env.sync()
    source_table.execute("DELETE FROM kb_articles WHERE id = 1")
    source_table.execute("UPDATE kb_articles SET body = NULL WHERE id = 2")
    counters = env.sync()
    assert counters["deleted"] == 2
    assert env.searchable() == {"3": "C"}


def test_rows_without_text_are_skipped_not_failed(env: Env, source_table: Any) -> None:
    insert(source_table, [(1, "A", None, None), (2, "B", "has text", None)])
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"], counters["failed"]) == (1, 1, 0)


def test_title_falls_back_to_table_and_id(env: Env, source_table: Any) -> None:
    insert(source_table, [(7, None, "body only", None)])
    env.sync()
    assert env.searchable() == {"7": "kb_articles 7"}


def test_records_checkpoint_and_idempotent_usage(env: Env, source_table: Any) -> None:
    insert(source_table, [(1, "A", "alpha", None)])
    env.sync()
    state = env.db.conn.execute(
        "SELECT resource_key, checkpoint FROM source_sync_states WHERE source_id = %s", (env.ids["source"],)
    ).fetchone()
    assert state == ("public.kb_articles", {"rows": 1, "mode": "full"})
    usage = env.db.conn.execute(
        "SELECT metric, quantity FROM usage_records WHERE project_id = %s ORDER BY metric", (env.ids["project"],)
    ).fetchall()
    assert ("documents_indexed", 1) in usage


def test_row_limit_fails_the_run_instead_of_truncating(env: Env, source_table: Any) -> None:
    insert(source_table, [(i, f"T{i}", f"text {i}", None) for i in range(1, 6)])
    env.sync()  # indexes all five
    with pytest.raises(ConfigError) as exc:
        env.sync({**env.config, "max_rows": 3})
    assert exc.value.code == "row_limit_exceeded"
    assert len(env.searchable()) == 5  # nothing was deleted by the failed run


def test_connection_is_read_only(env: Env, source_table: Any) -> None:
    """Even with a table that could be written, the processor's connection refuses writes."""
    conn = env.processor._connect(
        PostgresConfig.parse(env.config, allow_insecure=True),
        {"username": "postgres", "password": "postgres"},
        "127.0.0.1",
    )
    with conn, pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
        conn.execute("INSERT INTO kb_articles VALUES (99, 'x', 'y', 'z')")


def test_missing_table_is_a_configuration_error(env: Env) -> None:
    with pytest.raises(ConfigError) as exc:
        env.sync({**env.config, "table": "no_such_table"})
    assert exc.value.code == "db_object_not_found"


def test_wrong_password_is_an_auth_error(env: Env) -> None:
    bad = env.credential({"username": "postgres", "password": "definitely-wrong"})
    with pytest.raises(AuthError):
        env.sync(credential_id=bad)


def test_missing_credential_is_an_auth_error(env: Env) -> None:
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"


def test_undecryptable_credential_is_a_configuration_error(env: Env) -> None:
    other_key = base64.b64encode(bytes(range(1, 33))).decode()
    cid = env.credential({"username": "u", "password": "p"}, key=other_key)
    with pytest.raises(ConfigError) as exc:
        env.sync(credential_id=cid)
    assert exc.value.code == "credential_unreadable"


def test_private_hosts_are_refused_unless_allowed(env: Env, source_table: Any) -> None:
    strict = PostgresProcessor(env.pool, env.embedder, encryption_key=KEY_B64, allow_private_hosts=False)
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="MANUAL",
        source_id=env.ids["source"],
        source_type="POSTGRES",
        source_config={**env.config, "host": "127.0.0.1", "sslmode": "require"},
        credential_id=env.credential_id,
    )
    with pytest.raises(ConfigError) as exc:
        strict.run(job, lambda _s, _c=None: None)
    assert exc.value.code == "db_host_not_allowed"


def test_connection_test_reports_sample_and_estimate(env: Env, source_table: Any) -> None:
    insert(source_table, [(1, "A", "alpha", None), (2, "B", "beta", None)])
    source_table.execute("ANALYZE kb_articles")
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="TEST",
        source_id=env.ids["source"],
        source_type="POSTGRES",
        source_config=env.config,
        credential_id=env.credential_id,
    )
    result = env.processor.test(job)
    assert result == {"ok": 1, "sample_rows": 2, "estimated_rows": 2, "over_row_limit": 0}
    assert env.searchable() == {}  # nothing was indexed
    over = env.processor.test(ClaimedJob(**{**job.__dict__, "source_config": {**env.config, "max_rows": 1}}))
    assert over["over_row_limit"] == 1


def test_connection_test_catches_a_wrong_column(env: Env) -> None:
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="TEST",
        source_id=env.ids["source"],
        source_type="POSTGRES",
        source_config={**env.config, "text_columns": ["nope"]},
        credential_id=env.credential_id,
    )
    with pytest.raises(ConfigError) as exc:
        env.processor.test(job)
    assert exc.value.code == "db_object_not_found"


# ---- incremental sync with a watermark column ----


@pytest.fixture
def incremental(env: Env, source_table: Any) -> Env:
    source_table.execute("ALTER TABLE kb_articles ADD COLUMN updated_at timestamptz")
    env.config = {**env.config, "watermark_column": "updated_at"}
    return env


def put_row(conn: psycopg.Connection[Any], id_: int, body: str, at: str, title: str | None = None) -> None:
    conn.execute(
        "INSERT INTO kb_articles (id, title, body, updated_at) VALUES (%s, %s, %s, %s::timestamptz)"
        " ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body,"
        " updated_at = EXCLUDED.updated_at",
        (id_, title or f"T{id_}", body, at),
    )


def checkpoint(env: Env) -> dict[str, Any]:
    row = env.db.conn.execute(
        "SELECT checkpoint FROM source_sync_states WHERE source_id = %s", (env.ids["source"],)
    ).fetchone()
    assert row is not None
    return dict(row[0])


def test_first_run_is_full_then_runs_read_only_what_changed(incremental: Env, source_table: Any) -> None:
    put_row(source_table, 1, "alpha", "2026-01-01 10:00+00")
    put_row(source_table, 2, "beta", "2026-01-02 10:00+00")
    first = incremental.sync()
    assert (first["indexed"], first["incremental"]) == (2, 0)
    assert checkpoint(incremental)["mode"] == "full"

    put_row(source_table, 3, "gamma", "2026-01-03 10:00+00")
    put_row(source_table, 1, "alpha changed", "2026-01-04 10:00+00")
    second = incremental.sync()
    assert second["incremental"] == 1
    # Row 2 is the boundary row (read again, skipped as unchanged); rows 1 and 3 changed.
    assert (second["discovered"], second["indexed"], second["skipped"]) == (3, 2, 1)
    assert set(incremental.searchable()) == {"1", "2", "3"}
    assert checkpoint(incremental)["mode"] == "incremental"


def test_unchanged_boundary_rows_are_reread_but_not_reembedded(incremental: Env, source_table: Any) -> None:
    put_row(source_table, 1, "alpha", "2026-01-01 10:00+00")
    incremental.sync()
    again = incremental.sync()
    assert again["incremental"] == 1
    assert (again["discovered"], again["skipped"], again["indexed"]) == (1, 1, 0)


def test_row_written_with_the_same_timestamp_after_a_run_is_not_missed(incremental: Env, source_table: Any) -> None:
    put_row(source_table, 1, "alpha", "2026-01-01 10:00+00")
    incremental.sync()
    put_row(source_table, 2, "late arrival", "2026-01-01 10:00+00")
    incremental.sync()
    assert set(incremental.searchable()) == {"1", "2"}


def test_incremental_runs_do_not_delete_but_the_periodic_full_refresh_does(incremental: Env, source_table: Any) -> None:
    put_row(source_table, 1, "alpha", "2026-01-01 10:00+00")
    put_row(source_table, 2, "beta", "2026-01-02 10:00+00")
    incremental.sync()
    source_table.execute("DELETE FROM kb_articles WHERE id = 1")
    quick = incremental.sync()
    assert (quick["incremental"], quick["deleted"]) == (1, 0)
    assert set(incremental.searchable()) == {"1", "2"}  # deletions wait for the full refresh

    incremental.db.conn.execute(
        "UPDATE source_sync_states SET checkpoint = jsonb_set(checkpoint, '{last_full_at}', to_jsonb(%s::text))"
        " WHERE source_id = %s",
        ("2020-01-01T00:00:00+00:00", incremental.ids["source"]),
    )
    full = incremental.sync()
    assert (full["incremental"], full["deleted"]) == (0, 1)
    assert set(incremental.searchable()) == {"2"}


def test_failed_run_does_not_advance_the_checkpoint(incremental: Env, source_table: Any) -> None:
    put_row(source_table, 1, "alpha", "2026-01-01 10:00+00")
    incremental.sync()
    before = checkpoint(incremental)
    put_row(source_table, 2, "beta", "2026-01-05 10:00+00")
    with pytest.raises(ConfigError):
        incremental.sync({**incremental.config, "text_columns": ["body"], "table": "missing"})
    assert checkpoint(incremental) == before
    assert incremental.sync()["indexed"] == 1  # the next good run still picks row 2 up


def test_rows_with_a_null_watermark_are_caught_by_the_full_refresh(incremental: Env, source_table: Any) -> None:
    source_table.execute("INSERT INTO kb_articles (id, title, body) VALUES (9, 'No stamp', 'never stamped')")
    incremental.sync()
    assert "9" in incremental.searchable()  # first pass is full


@pytest.mark.parametrize(
    "patch", [{"sync_mode": "incremental"}, {"sync_mode": "sometimes"}, {"watermark_column": "a b"}]
)
def test_bad_incremental_config_is_rejected(patch: dict[str, Any]) -> None:
    from ingest_worker.postgres_processor import PostgresConfig

    base = {"host": "h", "database": "d", "table": "t", "id_column": "id", "text_columns": ["b"]}
    with pytest.raises(ConfigError):
        PostgresConfig.parse({**base, **patch})


def test_connection_test_checks_the_watermark_column_exists(incremental: Env) -> None:
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=incremental.ids["org"],
        project_id=incremental.ids["project"],
        pipeline_id=incremental.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="TEST",
        source_id=incremental.ids["source"],
        source_type="POSTGRES",
        source_config={**incremental.config, "watermark_column": "no_such_column"},
        credential_id=incremental.credential_id,
    )
    with pytest.raises(ConfigError) as exc:
        incremental.processor.test(job)
    assert exc.value.code == "db_object_not_found"
