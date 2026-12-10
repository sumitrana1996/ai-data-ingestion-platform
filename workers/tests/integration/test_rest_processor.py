"""REST sync end to end against a real local HTTP server and real Postgres."""

from __future__ import annotations

import json
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.indexer import Scope
from ingest_worker.queue import ClaimedJob
from ingest_worker.rest_processor import RestProcessor

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt


class FakeApi:
    """A tiny JSON API whose behaviour each test controls through attributes."""

    def __init__(self) -> None:
        self.records: list[dict[str, Any]] = []
        self.status = 200
        self.headers_seen: list[dict[str, str]] = []
        self.requests: list[str] = []
        self.require_token: str | None = None
        self.body_override: bytes | None = None
        self.redirect_to: str | None = None
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                api.requests.append(self.path)
                api.headers_seen.append({k.lower(): v for k, v in self.headers.items()})
                if api.redirect_to:
                    self.send_response(302)
                    self.send_header("Location", api.redirect_to)
                    self.end_headers()
                    return
                if api.require_token and self.headers.get("Authorization") != f"Bearer {api.require_token}":
                    self.send_response(401)
                    self.end_headers()
                    return
                if api.status != 200:
                    self.send_response(api.status)
                    self.end_headers()
                    return
                q = parse_qs(urlparse(self.path).query)
                if api.body_override is not None:
                    payload = api.body_override
                elif (
                    "cursor" in q or "after" in urlparse(self.path).path or urlparse(self.path).path.endswith("/cursor")
                ):
                    start = int(q.get("cursor", ["0"])[0])
                    chunk = api.records[start : start + 2]
                    nxt = start + 2 if start + 2 < len(api.records) else None
                    payload = json.dumps({"results": chunk, "meta": {"next": nxt}}).encode()
                elif urlparse(self.path).path.endswith("/cursor-start"):
                    payload = json.dumps(
                        {"results": api.records[:2], "meta": {"next": 2 if len(api.records) > 2 else None}}
                    ).encode()
                elif "page" in q:
                    page, size = int(q["page"][0]), int(q.get("per_page", ["2"])[0])
                    payload = json.dumps({"data": api.records[(page - 1) * size : page * size]}).encode()
                else:
                    payload = json.dumps({"data": api.records}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def api() -> Iterator[FakeApi]:
    a = FakeApi()
    yield a
    a.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], api: FakeApi) -> None:
        self.db, self.pool, self.api = db, pool, api
        self.ids = db.pipeline()
        self.scope = Scope(self.ids["org"], self.ids["project"], self.ids["source"])
        self.embedder = FakeEmbedder(16)
        self.processor = RestProcessor(pool, self.embedder, encryption_key=KEY_B64, allow_private_hosts=True)
        self.config: dict[str, Any] = {
            "url": f"{api.base}/articles",
            "items_path": "data",
            "id_field": "id",
            "title_field": "title",
            "text_fields": ["body", "tags"],
        }

    def credential(self, secret: dict[str, Any], key: str = KEY_B64) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'rest', %s, now())",
            (cid, self.ids["org"], encrypt(json.dumps(secret), key)),
        )
        return cid

    def sync(self, config: dict[str, Any] | None = None, credential_id: str | None = None) -> dict[str, int]:
        job = ClaimedJob(
            id=str(uuid.uuid4()),
            organization_id=self.ids["org"],
            project_id=self.ids["project"],
            pipeline_id=self.ids["pipeline"],
            attempts=1,
            max_attempts=5,
            trigger="MANUAL",
            source_id=self.ids["source"],
            source_type="REST",
            source_config=config or self.config,
            credential_id=credential_id,
        )
        return self.processor.run(job, lambda _s, _c=None: None)

    def searchable(self) -> dict[str, str]:
        rows = self.db.conn.execute(
            "SELECT external_id, title FROM documents WHERE source_id = %s AND status = 'ACTIVE'", (self.ids["source"],)
        ).fetchall()
        return {r[0]: r[1] for r in rows}


@pytest.fixture
def env(db: Factory, pool: ConnectionPool[Any], api: FakeApi) -> Env:
    return Env(db, pool, api)


def rec(i: int, body: str | None = None, **extra: Any) -> dict[str, Any]:
    return {
        "id": i,
        "title": f"Article {i}",
        "body": body if body is not None else f"text {i}",
        "tags": ["a", "b"],
        **extra,
    }


def test_records_become_searchable_documents(env: Env) -> None:
    env.api.records = [rec(1, "Refunds within 30 days"), rec(2)]
    counters = env.sync()
    assert (counters["discovered"], counters["indexed"]) == (2, 2)
    assert env.searchable() == {"1": "Article 1", "2": "Article 2"}


def test_unchanged_records_are_skipped_and_removed_ones_deleted(env: Env) -> None:
    env.api.records = [rec(1), rec(2), rec(3)]
    env.sync()
    env.api.records = [rec(1), rec(2, "changed body")]
    counters = env.sync()
    assert (counters["skipped"], counters["indexed"], counters["deleted"]) == (1, 1, 1)
    assert set(env.searchable()) == {"1", "2"}


def test_page_number_pagination_reads_every_page(env: Env) -> None:
    env.api.records = [rec(i) for i in range(1, 6)]
    config = {**env.config, "pagination": {"type": "page", "size_param": "per_page", "size": 2}}
    counters = env.sync(config)
    assert counters["indexed"] == 5
    assert len([r for r in env.api.requests if "page=" in r]) == 3  # 2 + 2 + 1 (short page ends it)


def test_cursor_pagination_follows_the_next_cursor(env: Env) -> None:
    env.api.records = [rec(i) for i in range(1, 6)]
    config = {
        **env.config,
        "url": f"{env.api.base}/cursor-start",
        "items_path": "results",
        "pagination": {"type": "cursor", "cursor_param": "cursor", "next_cursor_path": "meta.next"},
    }
    assert env.sync(config)["indexed"] == 5


def test_page_limit_fails_the_run_without_deleting_anything(env: Env) -> None:
    env.api.records = [rec(i) for i in range(1, 7)]
    config = {**env.config, "pagination": {"type": "page", "size_param": "per_page", "size": 2}}
    env.sync(config)
    with pytest.raises(ConfigError) as exc:
        env.sync({**config, "max_pages": 2})
    assert exc.value.code == "page_limit_exceeded"
    assert len(env.searchable()) == 6


def test_record_limit_fails_the_run(env: Env) -> None:
    env.api.records = [rec(i) for i in range(1, 5)]
    with pytest.raises(ConfigError) as exc:
        env.sync({**env.config, "max_items": 3})
    assert exc.value.code == "record_limit_exceeded"


def test_records_without_ids_or_text_are_counted_not_fatal(env: Env) -> None:
    env.api.records = [
        {"title": "no id", "body": "x"},
        {"id": 2, "title": "t", "body": "", "tags": None},
        {"id": 3, "title": "t", "body": None, "tags": None},
        rec(4),
        rec(4),
    ]
    counters = env.sync()
    assert (counters["indexed"], counters["failed"], counters["skipped"]) == (
        1,
        2,
        2,
    )  # missing id and duplicate id fail


def test_bearer_credential_is_sent(env: Env) -> None:
    env.api.records = [rec(1)]
    env.api.require_token = "tok-123"  # noqa: S105
    with pytest.raises(AuthError):
        env.sync()
    cid = env.credential({"type": "bearer", "token": "tok-123"})
    assert env.sync(credential_id=cid)["indexed"] == 1
    assert env.api.headers_seen[-1]["authorization"] == "Bearer tok-123"


def test_custom_header_credential(env: Env) -> None:
    env.api.records = [rec(1)]
    env.sync(credential_id=env.credential({"type": "header", "name": "X-Api-Key", "value": "k"}))
    assert env.api.headers_seen[-1]["x-api-key"] == "k"


def test_static_params_are_sent(env: Env) -> None:
    env.api.records = [rec(1)]
    env.sync({**env.config, "params": {"status": "published"}})
    assert "status=published" in env.api.requests[-1]


def test_redirects_are_refused(env: Env) -> None:
    env.api.redirect_to = "http://169.254.169.254/latest/meta-data/"
    with pytest.raises(ConfigError) as exc:
        env.sync()
    assert exc.value.code == "redirect_not_allowed"
    assert len(env.api.requests) == 1


@pytest.mark.parametrize(
    ("status", "error"), [(401, AuthError), (404, ConfigError), (429, TransientError), (503, TransientError)]
)
def test_error_statuses_map_to_job_errors(env: Env, status: int, error: type[Exception]) -> None:
    env.api.status = status
    with pytest.raises(error):
        env.sync()


def test_bad_json_and_wrong_shape_are_configuration_errors(env: Env) -> None:
    env.api.body_override = b"<html>nope</html>"
    with pytest.raises(ConfigError) as exc:
        env.sync()
    assert exc.value.code == "invalid_json"
    env.api.body_override = b'{"other": []}'
    with pytest.raises(ConfigError) as exc2:
        env.sync()
    assert exc2.value.code == "items_not_found"


def test_unreachable_api_is_retryable(env: Env) -> None:
    env.api.close()
    with pytest.raises(TransientError):
        env.sync()


def test_private_addresses_are_refused_unless_allowed(env: Env) -> None:
    env.api.records = [rec(1)]
    strict = RestProcessor(env.pool, env.embedder, encryption_key=KEY_B64, allow_private_hosts=False)
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="MANUAL",
        source_id=env.ids["source"],
        source_type="REST",
        source_config={**env.config, "url": "https://127.0.0.1:1/articles"},
        credential_id=None,
    )
    with pytest.raises(ConfigError) as exc:
        strict.run(job, lambda _s, _c=None: None)
    assert exc.value.code == "host_not_allowed"


def test_connection_test_samples_the_first_page_only(env: Env) -> None:
    env.api.records = [rec(i) for i in range(1, 6)]
    config = {**env.config, "pagination": {"type": "page", "size_param": "per_page", "size": 2}}
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="TEST",
        source_id=env.ids["source"],
        source_type="REST",
        source_config=config,
        credential_id=None,
    )
    assert env.processor.test(job) == {"ok": 1, "sample_records": 2, "records_with_id": 2, "records_with_text": 2}
    assert len(env.api.requests) == 1
    assert env.searchable() == {}


@pytest.mark.parametrize(
    ("patch", "code"),
    [({"id_field": "missing"}, "id_field_not_found"), ({"text_fields": ["missing"]}, "text_fields_not_found")],
)
def test_connection_test_catches_wrong_field_names(env: Env, patch: dict[str, Any], code: str) -> None:
    env.api.records = [rec(1)]
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=env.ids["org"],
        project_id=env.ids["project"],
        pipeline_id=env.ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="TEST",
        source_id=env.ids["source"],
        source_type="REST",
        source_config={**env.config, **patch},
        credential_id=None,
    )
    with pytest.raises(ConfigError) as exc:
        env.processor.test(job)
    assert exc.value.code == code
