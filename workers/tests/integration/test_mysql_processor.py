"""MySQL sync end to end against a real MariaDB/MySQL server and real Postgres (for the index)."""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Iterator
from typing import Any

import pymysql
import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.indexer import Scope
from ingest_worker.mysql_processor import MysqlProcessor
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

MY = {
    "host": os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
    "port": int(os.environ.get("TEST_MYSQL_PORT", "3306")),
    "user": os.environ.get("TEST_MYSQL_USER", "reader"),
    "password": os.environ.get("TEST_MYSQL_PASSWORD", "readerpw"),
    "database": os.environ.get("TEST_MYSQL_DATABASE", "ingest_test"),
}


@pytest.fixture
def my() -> Iterator[Any]:
    conn = pymysql.connect(**MY, autocommit=True)
    with conn.cursor() as cur:
        cur.execute("DROP TABLE IF EXISTS kb_articles")
        cur.execute("CREATE TABLE kb_articles (id INT PRIMARY KEY, title TEXT, body TEXT, notes TEXT)")
    yield conn
    with conn.cursor() as cur:
        cur.execute("DROP TABLE IF EXISTS kb_articles")
    conn.close()


def insert(conn: Any, rows: list[tuple[int, str | None, str | None, str | None]]) -> None:
    with conn.cursor() as cur:
        cur.executemany("INSERT INTO kb_articles VALUES (%s, %s, %s, %s)", rows)


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any]) -> None:
        self.db, self.pool = db, pool
        self.ids = db.pipeline()
        self.scope = Scope(self.ids["org"], self.ids["project"], self.ids["source"])
        self.config: dict[str, Any] = {
            "host": MY["host"],
            "port": MY["port"],
            "database": MY["database"],
            "table": "kb_articles",
            "id_column": "id",
            "text_columns": ["body", "notes"],
            "title_column": "title",
            "tls": "disable",
        }
        self.credential_id = self.credential({"username": MY["user"], "password": MY["password"]})
        self.processor = MysqlProcessor(pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True)

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'mysql', %s, now())",
            (cid, self.ids["org"], encrypt(json.dumps(secret))),
        )
        return cid

    def job(
        self, config: dict[str, Any] | None = None, credential_id: str | None = "default", trigger: str = "MANUAL"
    ) -> ClaimedJob:
        return ClaimedJob(
            id=str(uuid.uuid4()),
            organization_id=self.ids["org"],
            project_id=self.ids["project"],
            pipeline_id=self.ids["pipeline"],
            attempts=1,
            max_attempts=5,
            trigger=trigger,
            source_id=self.ids["source"],
            source_type="MYSQL",
            source_config=config or self.config,
            credential_id=self.credential_id if credential_id == "default" else credential_id,
        )

    def sync(self, **kw: Any) -> dict[str, int]:
        return self.processor.run(self.job(**kw), lambda _s, _c=None: None)

    def searchable(self) -> dict[str, str]:
        rows = self.db.conn.execute(
            "SELECT external_id, title FROM documents WHERE source_id = %s AND status = 'ACTIVE'", (self.ids["source"],)
        ).fetchall()
        return {r[0]: r[1] for r in rows}


@pytest.fixture
def env(db: Factory, pool: ConnectionPool[Any], my: Any) -> Env:
    return Env(db, pool)


def test_each_row_becomes_a_searchable_document(env: Env, my: Any) -> None:
    insert(
        my,
        [
            (1, "Refunds", "Refunds within 30 days.", "Original payment method."),
            (2, "Parking", "Closes at 9 pm.", None),
        ],
    )
    counters = env.sync()
    assert (counters["discovered"], counters["indexed"]) == (2, 2)
    assert env.searchable() == {"1": "Refunds", "2": "Parking"}


def test_unchanged_rows_are_skipped_changed_reindexed_and_missing_deleted(env: Env, my: Any) -> None:
    insert(my, [(1, "A", "alpha", None), (2, "B", "beta", None), (3, "C", "gamma", None)])
    env.sync()
    with my.cursor() as cur:
        cur.execute("UPDATE kb_articles SET body = 'beta changed' WHERE id = 2")
        cur.execute("DELETE FROM kb_articles WHERE id = 1")
        cur.execute("UPDATE kb_articles SET body = NULL WHERE id = 3")
    counters = env.sync()
    assert (counters["indexed"], counters["deleted"]) == (1, 2)
    assert env.searchable() == {"2": "B"}


def test_rows_without_text_are_skipped_and_title_falls_back(env: Env, my: Any) -> None:
    insert(my, [(1, "A", None, None), (7, None, "body only", None)])
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"], counters["failed"]) == (1, 1, 0)
    assert env.searchable() == {"7": "kb_articles 7"}


def test_records_checkpoint_and_usage(env: Env, my: Any) -> None:
    insert(my, [(1, "A", "alpha", None)])
    env.sync()
    state = env.db.conn.execute(
        "SELECT resource_key, checkpoint FROM source_sync_states WHERE source_id = %s", (env.ids["source"],)
    ).fetchone()
    assert state == (f"{MY['database']}.kb_articles", {"rows": 1})


def test_row_limit_fails_the_run_without_deleting(env: Env, my: Any) -> None:
    insert(my, [(i, f"T{i}", f"text {i}", None) for i in range(1, 6)])
    env.sync()
    with pytest.raises(ConfigError) as exc:
        env.sync(config={**env.config, "max_rows": 3})
    assert exc.value.code == "row_limit_exceeded"
    assert len(env.searchable()) == 5


def test_connection_is_read_only(env: Env, my: Any) -> None:
    conn = env.processor._connect(
        MysqlConfigForTest(env.config), {"username": MY["user"], "password": MY["password"]}, "127.0.0.1"
    )
    with conn.cursor() as cur, pytest.raises(pymysql.err.OperationalError):
        cur.execute("INSERT INTO kb_articles VALUES (99, 'x', 'y', 'z')")
    conn.close()


def MysqlConfigForTest(raw: dict[str, Any]) -> Any:
    from ingest_worker.mysql_processor import MysqlConfig

    return MysqlConfig(raw, allow_insecure=True)


def test_missing_table_wrong_password_and_missing_credential(env: Env) -> None:
    with pytest.raises(ConfigError) as exc:
        env.sync(config={**env.config, "table": "no_such_table"})
    assert exc.value.code == "db_object_not_found"
    with pytest.raises(AuthError):
        env.sync(credential_id=env.credential({"username": MY["user"], "password": "definitely-wrong"}))
    with pytest.raises(AuthError) as exc2:
        env.sync(credential_id=None)
    assert exc2.value.code == "credential_missing"


def test_unreachable_server_is_retryable(env: Env) -> None:
    with pytest.raises(TransientError):
        env.sync(config={**env.config, "port": 1})


def test_private_hosts_are_refused_unless_allowed(env: Env) -> None:
    strict = MysqlProcessor(env.pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=False)
    with pytest.raises(ConfigError) as exc:
        strict.run(env.job(config={**env.config, "tls": "require"}), lambda _s, _c=None: None)
    assert exc.value.code == "db_host_not_allowed"


def test_connection_test_reports_sample_and_catches_wrong_columns(env: Env, my: Any) -> None:
    insert(my, [(1, "A", "alpha", None), (2, "B", "beta", None)])
    result = env.processor.test(env.job(trigger="TEST"))
    assert result["ok"] == 1 and result["sample_rows"] == 2 and result["over_row_limit"] == 0
    assert env.searchable() == {}
    with pytest.raises(ConfigError) as exc:
        env.processor.test(env.job(config={**env.config, "text_columns": ["nope"]}, trigger="TEST"))
    assert exc.value.code == "db_object_not_found"
