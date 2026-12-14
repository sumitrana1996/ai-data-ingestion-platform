# ruff: noqa: S105
"""OAuth token renewal against a fake token endpoint and real Postgres."""

from __future__ import annotations

import json
import threading
import time
import uuid
from collections.abc import Iterator
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs

import pytest
from psycopg_pool import ConnectionPool

from ingest_worker import oauth
from ingest_worker.crypto import decrypt_secret
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError
from ingest_worker.notion_processor import NotionProcessor
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt


class FakeTokenServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.reply: dict[str, Any] = {"access_token": "new-token", "expires_in": 3600}
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode()
                body = (
                    json.loads(raw)
                    if "json" in self.headers.get("Content-Type", "")
                    else {k: v[0] for k, v in parse_qs(raw).items()}
                )
                server.requests.append({"body": body, "auth": self.headers.get("Authorization")})
                out = json.dumps(server.reply).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/token"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()


@pytest.fixture
def token_server(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeTokenServer]:
    server = FakeTokenServer()
    monkeypatch.setitem(oauth.PROVIDERS, "GOOGLE_DRIVE", replace(oauth.PROVIDERS["GOOGLE_DRIVE"], token_url=server.url))
    monkeypatch.setitem(oauth.PROVIDERS, "NOTION", replace(oauth.PROVIDERS["NOTION"], token_url=server.url))
    monkeypatch.setenv("GOOGLE_OAUTH_CLIENT_ID", "gid")
    monkeypatch.setenv("GOOGLE_OAUTH_CLIENT_SECRET", "gsecret")
    monkeypatch.setenv("NOTION_OAUTH_CLIENT_ID", "nid")
    monkeypatch.setenv("NOTION_OAUTH_CLIENT_SECRET", "nsecret")
    yield server
    server.httpd.shutdown()


def store(db: Factory, secret: dict[str, Any]) -> tuple[dict[str, str], str]:
    ids = db.pipeline()
    cid = str(uuid.uuid4())
    db.conn.execute(
        "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
        " VALUES (%s, %s, 'google_drive', %s, now())",
        (cid, ids["org"], encrypt(json.dumps(secret))),
    )
    return ids, cid


def stored(db: Factory, cid: str) -> dict[str, Any]:
    row = db.conn.execute("SELECT encrypted_secret FROM connector_credentials WHERE id = %s", (cid,)).fetchone()
    assert row is not None
    return json.loads(decrypt_secret(row[0], KEY_B64))


def refresh(
    pool: ConnectionPool[Any], ids: dict[str, str], cid: str, source_type: str = "GOOGLE_DRIVE"
) -> dict[str, Any]:
    return oauth.refresh_credential(
        pool, KEY_B64, credential_id=cid, organization_id=ids["org"], source_type=source_type, allow_private=True
    )


def test_needs_refresh_only_for_expiring_tokens_with_a_refresh_token() -> None:
    now = 1_000_000.0
    assert oauth.needs_refresh({"refresh_token": "r", "expires_at": now + 60}, now)
    assert oauth.needs_refresh({"refresh_token": "r", "expires_at": now - 5}, now)
    assert not oauth.needs_refresh({"refresh_token": "r", "expires_at": now + 7200}, now)
    assert not oauth.needs_refresh({"expires_at": now - 5}, now)  # no refresh token, nothing to do
    assert not oauth.needs_refresh({"refresh_token": "r"}, now)  # never expires
    assert not oauth.needs_refresh({"token": "t"}, now)


def test_expiring_token_is_renewed_and_saved_encrypted(
    db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer
) -> None:
    soon = int(time.time()) + 30
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": soon, "account": "a@b.c"})
    result = refresh(pool, ids, cid)
    assert result["token"] == "new-token" and result["refresh_token"] == "r1" and result["account"] == "a@b.c"
    assert result["expires_at"] > soon + 3000
    assert stored(db, cid) == result
    assert token_server.requests[0]["body"] == {
        "grant_type": "refresh_token",
        "refresh_token": "r1",
        "client_id": "gid",
        "client_secret": "gsecret",
    }
    # A second call sees a fresh token and does not call the provider again.
    refresh(pool, ids, cid)
    assert len(token_server.requests) == 1


def test_rotated_refresh_token_is_kept(db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer) -> None:
    token_server.reply = {"access_token": "t2", "refresh_token": "r2", "expires_in": 3600}
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": 1})
    assert refresh(pool, ids, cid)["refresh_token"] == "r2"
    assert stored(db, cid)["refresh_token"] == "r2"


def test_notion_style_providers_use_basic_auth_and_json(
    db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer
) -> None:
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": 1})
    refresh(pool, ids, cid, "NOTION")
    request = token_server.requests[0]
    assert request["body"] == {"grant_type": "refresh_token", "refresh_token": "r1"}
    assert request["auth"] is not None and request["auth"].startswith("Basic ")


def test_revoked_access_asks_the_user_to_reconnect(
    db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer
) -> None:
    token_server.reply = {"error": "invalid_grant"}
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": 1})
    with pytest.raises(AuthError) as err:
        refresh(pool, ids, cid)
    assert err.value.code == "oauth_reconnect_needed"
    assert stored(db, cid)["token"] == "old"


def test_missing_client_settings_is_a_configuration_error(
    db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("GOOGLE_OAUTH_CLIENT_SECRET")
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": 1})
    with pytest.raises(ConfigError) as err:
        refresh(pool, ids, cid)
    assert err.value.code == "oauth_not_configured"


def test_processors_renew_through_load_credential(
    db: Factory, pool: ConnectionPool[Any], token_server: FakeTokenServer
) -> None:
    ids, cid = store(db, {"oauth": True, "token": "old", "refresh_token": "r1", "expires_at": 1})
    processor = NotionProcessor(pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True)
    job = ClaimedJob(
        id=str(uuid.uuid4()),
        organization_id=ids["org"],
        project_id=ids["project"],
        pipeline_id=ids["pipeline"],
        attempts=1,
        max_attempts=5,
        trigger="MANUAL",
        source_id=ids["source"],
        source_type="GOOGLE_DRIVE",
        source_config={},
        credential_id=cid,
    )
    assert processor.load_credential(job, required=True)["token"] == "new-token"
