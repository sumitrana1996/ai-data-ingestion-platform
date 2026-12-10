"""Confluence sync end to end against a local fake of the Confluence REST API and real Postgres."""

from __future__ import annotations

import base64
import json
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.confluence_processor import ConfluenceProcessor
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.indexer import Scope
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

EMAIL = "bot@example.com"
TOKEN = "api-token-123"  # noqa: S105
GOOD_AUTH = "Basic " + base64.b64encode(f"{EMAIL}:{TOKEN}".encode()).decode()


class FakeConfluence:
    def __init__(self) -> None:
        self.pages: dict[str, dict[str, Any]] = {}
        self.status = 200
        self.calls: list[str] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, payload: Any) -> None:
                raw = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                api.calls.append(self.path)
                if self.headers.get("Authorization") != GOOD_AUTH:
                    return self._send(401, {})
                if api.status != 200:
                    return self._send(api.status, {})
                url = urlsplit(self.path)
                q = parse_qs(url.query)
                if url.path.endswith("/rest/api/content"):
                    space = q.get("spaceKey", [None])[0]
                    start, limit = int(q["start"][0]), int(q["limit"][0])
                    rows = [p for p in api.pages.values() if space in (None, p["space"])]
                    rows = rows[start : start + limit]
                    return self._send(
                        200,
                        {
                            "results": [
                                {"id": p["id"], "title": p["title"], "version": {"number": p["version"]}} for p in rows
                            ]
                        },
                    )
                page = api.pages.get(url.path.rsplit("/", 1)[1])
                if page is None:
                    return self._send(404, {})
                self._send(
                    200, {"id": page["id"], "title": page["title"], "body": {"storage": {"value": page["html"]}}}
                )

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}/wiki"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def put(self, page_id: str, title: str, html: str, version: int = 1, space: str = "ENG") -> None:
        self.pages[page_id] = {"id": page_id, "title": title, "html": html, "version": version, "space": space}

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def wiki() -> Iterator[FakeConfluence]:
    w = FakeConfluence()
    yield w
    w.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], wiki: FakeConfluence) -> None:
        self.db, self.pool, self.wiki = db, pool, wiki
        self.ids = db.pipeline()
        self.scope = Scope(self.ids["org"], self.ids["project"], self.ids["source"])
        self.processor = ConfluenceProcessor(
            pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True, pause=0
        )
        self.credential_id = self.credential({"email": EMAIL, "api_token": TOKEN})

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'confluence', %s, now())",
            (cid, self.ids["org"], encrypt(json.dumps(secret))),
        )
        return cid

    def job(self, credential_id: str | None = "default", config: dict[str, Any] | None = None) -> ClaimedJob:
        return ClaimedJob(
            id=str(uuid.uuid4()),
            organization_id=self.ids["org"],
            project_id=self.ids["project"],
            pipeline_id=self.ids["pipeline"],
            attempts=1,
            max_attempts=5,
            trigger="MANUAL",
            source_id=self.ids["source"],
            source_type="CONFLUENCE",
            source_config={"base_url": self.wiki.base, **(config or {})},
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
def env(db: Factory, pool: ConnectionPool[Any], wiki: FakeConfluence) -> Env:
    return Env(db, pool, wiki)


def test_pages_are_indexed_with_titles_across_list_pages(env: Env) -> None:
    for i in range(1, 4):
        env.wiki.put(f"{i}", f"Page {i}", f"<p>text {i}</p>")
    counters = env.sync()
    assert (counters["discovered"], counters["indexed"]) == (3, 3)
    assert env.searchable() == {"1": "Page 1", "2": "Page 2", "3": "Page 3"}


def test_unchanged_versions_are_not_read_again(env: Env) -> None:
    env.wiki.put("1", "A", "<p>alpha</p>")
    env.wiki.put("2", "B", "<p>beta</p>")
    env.sync()
    env.wiki.calls.clear()
    env.wiki.put("2", "B", "<p>beta changed</p>", version=2)
    counters = env.sync()
    assert (counters["skipped"], counters["indexed"]) == (1, 1)
    reads = [c for c in env.wiki.calls if "expand=body.storage" in c]
    assert len(reads) == 1 and "/content/2" in reads[0]


def test_pages_that_disappear_leave_the_index(env: Env) -> None:
    env.wiki.put("1", "A", "<p>alpha</p>")
    env.wiki.put("2", "B", "<p>beta</p>")
    env.sync()
    del env.wiki.pages["1"]
    assert env.sync()["deleted"] == 1
    assert env.searchable() == {"2": "B"}


def test_space_keys_restrict_what_is_listed(env: Env) -> None:
    env.wiki.put("1", "Eng", "<p>alpha</p>", space="ENG")
    env.wiki.put("2", "HR", "<p>beta</p>", space="HR")
    env.sync(config={"space_keys": ["ENG"]})
    assert env.searchable() == {"1": "Eng"}
    assert any("spaceKey=ENG" in c for c in env.wiki.calls)


def test_empty_pages_are_skipped(env: Env) -> None:
    env.wiki.put("1", "Empty", "")
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"]) == (0, 1)


def test_page_limit_fails_without_deleting(env: Env) -> None:
    for i in range(1, 4):
        env.wiki.put(f"{i}", f"P{i}", "<p>x</p>")
    env.sync()
    with pytest.raises(ConfigError) as exc:
        env.sync(config={"max_pages": 2})
    assert exc.value.code == "page_limit_exceeded"
    assert len(env.searchable()) == 3


@pytest.mark.parametrize(
    ("status", "error"), [(401, AuthError), (403, AuthError), (429, TransientError), (503, TransientError)]
)
def test_error_statuses_map_to_job_errors(env: Env, status: int, error: type[Exception]) -> None:
    env.wiki.status = status
    with pytest.raises(error):
        env.sync()


def test_credential_problems_and_bad_config(env: Env) -> None:
    with pytest.raises(AuthError):
        env.sync(credential_id=env.credential({"email": EMAIL, "api_token": "wrong"}))
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"
    with pytest.raises(ConfigError):
        env.sync(credential_id=env.credential({"email": EMAIL}))
    with pytest.raises(ConfigError):
        env.sync(config={"base_url": "nope"})


def test_unreachable_site_is_retryable(env: Env) -> None:
    env.wiki.close()
    with pytest.raises(TransientError):
        env.sync()


def test_connection_test_reports_a_sample_without_indexing(env: Env) -> None:
    assert env.processor.test(env.job()) == {"ok": 1, "sample_pages": 0, "has_more": 0}
    for i in range(1, 13):
        env.wiki.put(f"{i}", f"P{i}", "<p>x</p>")
    assert env.processor.test(env.job()) == {"ok": 1, "sample_pages": 10, "has_more": 1}
    assert env.searchable() == {}
