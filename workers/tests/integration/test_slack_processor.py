"""Slack sync end to end against a local fake of the Slack Web API and real Postgres."""

from __future__ import annotations

import json
import threading
import time
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.queue import ClaimedJob
from ingest_worker.slack_processor import SlackProcessor

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

TOKEN = "xoxb-test-token"  # noqa: S105
DAY = 86_400


class FakeSlack:
    def __init__(self) -> None:
        self.channels: dict[str, dict[str, Any]] = {}
        self.messages: dict[str, list[dict[str, Any]]] = {}
        self.replies: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self.users: list[dict[str, Any]] = []
        self.http_status = 200
        self.forced_error: str | None = None
        self.calls: list[str] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, payload: dict[str, Any], status: int = 200) -> None:
                raw = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                q = {k: v[0] for k, v in parse_qs(url.query).items()}
                method = url.path.rsplit("/", 1)[1]
                api.calls.append(method)
                if api.http_status != 200:
                    return self._send({}, api.http_status)
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    return self._send({"ok": False, "error": "invalid_auth"})
                if api.forced_error:
                    return self._send({"ok": False, "error": api.forced_error, "needed": "channels:history"})
                if method == "auth.test":
                    return self._send({"ok": True, "team": "t"})
                if method == "users.list":
                    if not api.users:
                        return self._send({"ok": False, "error": "missing_scope"})
                    return self._send({"ok": True, "members": api.users})
                if method == "conversations.list":
                    rows = list(api.channels.values())
                    start = int(q.get("cursor") or 0)
                    chunk = rows[start : start + 2]
                    nxt = str(start + 2) if start + 2 < len(rows) else ""
                    return self._send({"ok": True, "channels": chunk, "response_metadata": {"next_cursor": nxt}})
                if method == "conversations.info":
                    c = api.channels.get(q["channel"])
                    return self._send({"ok": True, "channel": c} if c else {"ok": False, "error": "channel_not_found"})
                if method == "conversations.history":
                    oldest = float(q["oldest"])
                    rows = [m for m in api.messages.get(q["channel"], []) if float(m["ts"]) >= oldest]
                    start = int(q.get("cursor") or 0)
                    chunk = rows[start : start + 3]
                    more = start + 3 < len(rows)
                    return self._send(
                        {
                            "ok": True,
                            "messages": chunk,
                            "has_more": more,
                            "response_metadata": {"next_cursor": str(start + 3) if more else ""},
                        }
                    )
                if method == "conversations.replies":
                    thread = api.replies.get((q["channel"], q["ts"]), [])
                    return self._send({"ok": True, "messages": thread, "has_more": False})
                self._send({"ok": False, "error": "unknown_method"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}/api"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def channel(self, cid: str, name: str, member: bool = True) -> None:
        self.channels[cid] = {"id": cid, "name": name, "is_member": member}
        self.messages.setdefault(cid, [])

    def say(self, cid: str, days_ago: float, text: str, user: str = "U1", **extra: Any) -> str:
        ts = f"{time.time() - days_ago * DAY:.6f}"
        self.messages[cid].append({"ts": ts, "user": user, "text": text, **extra})
        self.messages[cid].sort(key=lambda m: float(m["ts"]))
        return ts

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def slack() -> Iterator[FakeSlack]:
    s = FakeSlack()
    s.users = [{"id": "U1", "name": "ana", "profile": {"display_name": "Ana"}}]
    yield s
    s.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], slack: FakeSlack) -> None:
        self.db, self.pool, self.slack = db, pool, slack
        self.ids = db.pipeline()
        self.processor = SlackProcessor(
            pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True, base_url=slack.base, pause=0
        )
        self.credential_id = self.credential({"token": TOKEN})

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'slack', %s, now())",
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
            source_type="SLACK",
            source_config=config or {},
            credential_id=self.credential_id if credential_id == "default" else credential_id,
        )

    def sync(self, **kw: Any) -> dict[str, int]:
        return self.processor.run(self.job(**kw), lambda _s, _c=None: None)

    def titles(self) -> dict[str, str]:
        rows = self.db.conn.execute(
            "SELECT external_id, title FROM documents WHERE source_id = %s AND status = 'ACTIVE'", (self.ids["source"],)
        ).fetchall()
        return {r[0]: r[1] for r in rows}

    def text(self) -> str:
        row = self.db.conn.execute(
            "SELECT string_agg(c.content, ' ') FROM chunks c"
            " JOIN document_versions v ON v.id = c.document_version_id WHERE v.organization_id = %s",
            (self.ids["org"],),
        ).fetchone()
        assert row is not None
        return str(row[0])


@pytest.fixture
def env(db: Factory, pool: ConnectionPool[Any], slack: FakeSlack) -> Env:
    return Env(db, pool, slack)


def test_each_channel_day_becomes_a_document_and_only_member_channels_are_read(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    s.channel("C002", "random")
    s.channel("C003", "secret", member=False)
    s.say("C001", 0.2, "ship it")
    s.say("C001", 2.2, "yesterday news")
    s.say("C002", 0.2, "lunch?")
    s.say("C003", 0.2, "should not be read")
    counters = env.sync()
    assert counters["indexed"] == 3
    titles = env.titles()
    assert len(titles) == 3 and all(k.split(":")[0] in ("C001", "C002") for k in titles)
    assert any(t.startswith("#general ") for t in titles.values())
    assert "should not be read" not in env.text()


def test_names_markup_and_thread_replies_are_rendered(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    parent = s.say("C001", 0.2, "who owns <#C001|general>? ping <@U1>", reply_count=1)
    s.messages["C001"][0]["thread_ts"] = parent
    s.replies[("C001", parent)] = [
        s.messages["C001"][0],
        {"ts": f"{float(parent) + 5:.6f}", "user": "U1", "text": "I do", "thread_ts": parent},
    ]
    env.sync()
    text = env.text()
    assert "Ana: who owns #general? ping @Ana" in text
    assert "↳" in text and "I do" in text


def test_history_pages_are_all_read_and_unchanged_days_are_skipped(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    for i in range(7):
        s.say("C001", 0.5 - i * 0.01, f"message {i}")
    first = env.sync()
    assert first["indexed"] >= 1
    second = env.sync()
    assert second["indexed"] == 0 and second["skipped"] == first["indexed"]


def test_days_outside_the_window_and_gone_channels_leave_the_index(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    s.channel("C002", "random")
    s.say("C001", 5, "old")
    s.say("C002", 0.1, "new")
    env.sync()
    assert len(env.titles()) == 2
    counters = env.sync(config={"days": 2})
    assert counters["deleted"] == 1
    assert [k.split(":")[0] for k in env.titles()] == ["C002"]
    s.channels["C002"]["is_member"] = False
    assert env.sync()["deleted"] == 1


def test_configured_channels_are_used_instead_of_listing(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    s.channel("C002", "random", member=False)
    s.say("C002", 0.1, "only this")
    env.sync(config={"channel_ids": ["C002"]})
    assert "conversations.list" not in s.calls
    assert "only this" in env.text()


def test_message_limit_fails_without_deleting(env: Env) -> None:
    s = env.slack
    s.channel("C001", "general")
    for i in range(4):
        s.say("C001", 0.1 + i * 0.001, f"m{i}")
    env.sync()
    with pytest.raises(ConfigError) as exc:
        env.sync(config={"max_messages": 2})
    assert exc.value.code == "message_limit_exceeded"
    assert len(env.titles()) == 1


def test_missing_users_scope_is_tolerated_but_other_scope_errors_are_not(env: Env) -> None:
    env.slack.users = []
    env.slack.channel("C001", "general")
    env.slack.say("C001", 0.1, "hello")
    env.sync()
    assert "U1: hello" in env.text()
    env.slack.forced_error = "missing_scope"
    with pytest.raises(ConfigError) as exc:
        env.sync()
    assert exc.value.code == "slack_missing_scope"


@pytest.mark.parametrize(
    ("error", "kind"),
    [
        ("invalid_auth", AuthError),
        ("token_revoked", AuthError),
        ("ratelimited", TransientError),
        ("fatal_error", TransientError),
        ("weird", ConfigError),
    ],
)
def test_slack_errors_map_to_job_errors(env: Env, error: str, kind: type[Exception]) -> None:
    env.slack.forced_error = error
    with pytest.raises(kind):
        env.sync()


@pytest.mark.parametrize(("status", "kind"), [(429, TransientError), (503, TransientError), (403, AuthError)])
def test_http_statuses_map_to_job_errors(env: Env, status: int, kind: type[Exception]) -> None:
    env.slack.http_status = status
    with pytest.raises(kind):
        env.sync()


def test_credentials_and_config_problems(env: Env) -> None:
    with pytest.raises(AuthError):
        env.sync(credential_id=env.credential({"token": "xoxb-wrong"}))
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"
    with pytest.raises(ConfigError):
        env.sync(credential_id=env.credential({}))
    with pytest.raises(ConfigError):
        env.sync(config={"days": 0})


def test_unreachable_slack_is_retryable(env: Env) -> None:
    env.slack.close()
    with pytest.raises(TransientError):
        env.sync()


def test_connection_test_counts_channels_without_indexing(env: Env) -> None:
    s = env.slack
    for i in range(3):
        s.channel(f"C00{i}", f"c{i}")
    s.channel("C009", "other", member=False)
    s.say("C000", 0.1, "x")
    assert env.processor.test(env.job()) == {"ok": 1, "channels": 3}
    assert env.titles() == {}
    env.slack.forced_error = "invalid_auth"
    with pytest.raises(AuthError):
        env.processor.test(env.job())
