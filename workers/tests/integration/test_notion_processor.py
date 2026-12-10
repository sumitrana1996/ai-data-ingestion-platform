"""Notion sync end to end against a local fake of the Notion API and real Postgres."""

from __future__ import annotations

import json
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.indexer import Scope
from ingest_worker.notion_processor import NotionProcessor
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

TOKEN = "secret_notion_token"  # noqa: S105


def rt(text: str) -> list[dict[str, str]]:
    return [{"plain_text": text}]


class FakeNotion:
    def __init__(self) -> None:
        self.pages: list[dict[str, Any]] = []
        self.children: dict[str, list[dict[str, Any]]] = {}
        self.status = 200
        self.calls: list[str] = []
        self.headers_seen: list[dict[str, str]] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _guard(self) -> bool:
                api.calls.append(f"{self.command} {self.path}")
                api.headers_seen.append({k.lower(): v for k, v in self.headers.items()})
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    self._send(401, {"object": "error", "code": "unauthorized"})
                    return False
                if api.status != 200:
                    self._send(api.status, {"object": "error"})
                    return False
                return True

            def do_POST(self) -> None:
                if not self._guard():
                    return
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                start = int(body.get("start_cursor", 0))
                size = 2
                chunk = api.pages[start : start + size]
                more = start + size < len(api.pages)
                self._send(
                    200, {"results": chunk, "has_more": more, "next_cursor": str(start + size) if more else None}
                )

            def do_GET(self) -> None:
                if not self._guard():
                    return
                block_id = self.path.split("/blocks/")[1].split("/children")[0]
                self._send(200, {"results": api.children.get(block_id, []), "has_more": False, "next_cursor": None})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def add_page(self, page_id: str, title: str, edited: str, blocks: list[dict[str, Any]], **extra: Any) -> None:
        self.pages = [p for p in self.pages if p["id"] != page_id]
        self.pages.append(
            {
                "id": page_id,
                "object": "page",
                "last_edited_time": edited,
                "archived": False,
                "properties": {"Name": {"type": "title", "title": rt(title)}},
                **extra,
            }
        )
        self.children[page_id] = blocks

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def para(text: str, **extra: Any) -> dict[str, Any]:
    return {"id": str(uuid.uuid4()), "type": "paragraph", "paragraph": {"rich_text": rt(text)}, **extra}


@pytest.fixture
def notion() -> Iterator[FakeNotion]:
    n = FakeNotion()
    yield n
    n.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], notion: FakeNotion) -> None:
        self.db, self.pool, self.notion = db, pool, notion
        self.ids = db.pipeline()
        self.scope = Scope(self.ids["org"], self.ids["project"], self.ids["source"])
        self.processor = NotionProcessor(
            pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True, base_url=notion.base, pause=0
        )
        self.credential_id = self.credential({"token": TOKEN})

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'notion', %s, now())",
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
            source_type="NOTION",
            source_config=config or {},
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
def env(db: Factory, pool: ConnectionPool[Any], notion: FakeNotion) -> Env:
    return Env(db, pool, notion)


def test_shared_pages_become_searchable_documents_across_search_pages(env: Env) -> None:
    for i in range(1, 4):
        env.notion.add_page(f"p{i}", f"Page {i}", "2026-01-01T00:00:00Z", [para(f"text of page {i}")])
    counters = env.sync()
    assert (counters["discovered"], counters["indexed"]) == (3, 3)
    assert env.searchable() == {"p1": "Page 1", "p2": "Page 2", "p3": "Page 3"}


def test_nested_blocks_are_read_and_the_token_is_sent_with_the_version_header(env: Env) -> None:
    toggle = {"id": "b1", "type": "toggle", "toggle": {"rich_text": rt("Details")}, "has_children": True}
    env.notion.add_page("p1", "Handbook", "2026-01-01T00:00:00Z", [toggle])
    env.notion.children["b1"] = [para("hidden inside the toggle")]
    env.sync()
    text = env.db.conn.execute(
        "SELECT string_agg(c.content, ' ') FROM chunks c"
        " JOIN document_versions v ON v.id = c.document_version_id WHERE v.organization_id = %s",
        (env.ids["org"],),
    ).fetchone()
    assert text is not None and "hidden inside the toggle" in text[0]
    assert env.notion.headers_seen[0]["notion-version"] == "2022-06-28"


def test_unedited_pages_cost_no_block_reads(env: Env) -> None:
    env.notion.add_page("p1", "A", "2026-01-01T00:00:00Z", [para("alpha")])
    env.notion.add_page("p2", "B", "2026-01-01T00:00:00Z", [para("beta")])
    env.sync()
    env.notion.calls.clear()
    env.notion.add_page("p2", "B", "2026-02-01T00:00:00Z", [para("beta changed")])
    counters = env.sync()
    assert (counters["skipped"], counters["indexed"]) == (1, 1)
    block_reads = [c for c in env.notion.calls if "/blocks/" in c]
    assert len(block_reads) == 1 and "p2" in block_reads[0]


def test_pages_that_are_unshared_or_archived_leave_the_index(env: Env) -> None:
    env.notion.add_page("p1", "A", "2026-01-01T00:00:00Z", [para("alpha")])
    env.notion.add_page("p2", "B", "2026-01-01T00:00:00Z", [para("beta")])
    env.notion.add_page("p3", "C", "2026-01-01T00:00:00Z", [para("gamma")])
    env.sync()
    env.notion.pages = [p for p in env.notion.pages if p["id"] != "p1"]
    env.notion.pages[0]["archived"] = True  # p2
    counters = env.sync()
    assert counters["deleted"] == 2
    assert env.searchable() == {"p3": "C"}


def test_empty_pages_are_skipped(env: Env) -> None:
    env.notion.add_page("p1", "Empty", "2026-01-01T00:00:00Z", [{"id": "x", "type": "divider", "divider": {}}])
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"]) == (0, 1)


def test_page_limit_fails_the_run_without_deleting(env: Env) -> None:
    for i in range(1, 4):
        env.notion.add_page(f"p{i}", f"P{i}", "2026-01-01T00:00:00Z", [para("x")])
    env.sync()
    with pytest.raises(ConfigError) as exc:
        env.sync(config={"max_pages": 2})
    assert exc.value.code == "page_limit_exceeded"
    assert len(env.searchable()) == 3


@pytest.mark.parametrize(
    ("status", "error"), [(401, AuthError), (403, AuthError), (429, TransientError), (503, TransientError)]
)
def test_error_statuses_map_to_job_errors(env: Env, status: int, error: type[Exception]) -> None:
    env.notion.status = status
    with pytest.raises(error):
        env.sync()


def test_wrong_token_and_missing_credential_are_auth_errors(env: Env) -> None:
    with pytest.raises(AuthError):
        env.sync(credential_id=env.credential({"token": "wrong"}))
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"
    with pytest.raises(ConfigError):
        env.sync(credential_id=env.credential({"nope": 1}))


def test_unreachable_notion_is_retryable(env: Env) -> None:
    env.notion.close()
    with pytest.raises(TransientError):
        env.sync()


def test_connection_test_reports_how_many_pages_are_shared(env: Env) -> None:
    assert env.processor.test(env.job()) == {"ok": 1, "sample_pages": 0, "has_more": 0}
    for i in range(1, 4):
        env.notion.add_page(f"p{i}", f"P{i}", "2026-01-01T00:00:00Z", [para("x")])
    result = env.processor.test(env.job())
    assert result["sample_pages"] == 2 and result["has_more"] == 1
    assert env.searchable() == {}
