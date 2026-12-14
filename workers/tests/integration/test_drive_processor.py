"""Google Drive sync end to end against a local fake of Google's token and Drive APIs and real Postgres."""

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
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from psycopg_pool import ConnectionPool

from ingest_worker.drive_processor import DriveProcessor
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

EMAIL = "bot@proj.iam.gserviceaccount.com"
ROOT = "rootFolder123"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PEM = KEY.private_bytes(
    serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
).decode()
FOLDER = "application/vnd.google-apps.folder"
DOC = "application/vnd.google-apps.document"
SHEET = "application/vnd.google-apps.spreadsheet"


def valid_assertion(assertion: str) -> bool:
    header, payload, sig = assertion.split(".")
    try:
        KEY.public_key().verify(
            base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)),
            f"{header}.{payload}".encode(),
            padding.PKCS1v15(),
            hashes.SHA256(),
        )
    except Exception:
        return False
    return True


class FakeGoogle:
    def __init__(self) -> None:
        self.files: dict[str, dict[str, Any]] = {}
        self.status = 200
        self.token_requests = 0
        self.calls: list[str] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, payload: Any, raw: bytes | None = None) -> None:
                body = raw if raw is not None else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                api.token_requests += 1
                form = parse_qs(self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode())
                if not valid_assertion(form.get("assertion", [""])[0]):
                    return self._send(400, {"error": "invalid_grant"})
                self._send(200, {"access_token": "good-token", "expires_in": 3600})

            def do_GET(self) -> None:
                api.calls.append(self.path)
                if self.headers.get("Authorization") != "Bearer good-token":
                    return self._send(401, {})
                if api.status != 200:
                    return self._send(api.status, {})
                url = urlsplit(self.path)
                q = parse_qs(url.query)
                if url.path == "/drive/v3/files":
                    parent = q["q"][0].split("'")[1]
                    rows = [f for f in api.files.values() if f["parent"] == parent]
                    size = int(q["pageSize"][0])
                    start = int(q.get("pageToken", ["0"])[0])
                    chunk = rows[start : start + size]
                    out: dict[str, Any] = {"files": [{k: v for k, v in f.items() if k != "data"} for f in chunk]}
                    if start + size < len(rows):
                        out["nextPageToken"] = str(start + size)
                    return self._send(200, out)
                parts = url.path.split("/")
                fid = parts[4]
                f = api.files.get(fid) or ({"id": ROOT, "mimeType": FOLDER} if fid == ROOT else None)
                if f is None:
                    return self._send(404, {})
                if len(parts) == 6 and parts[5] == "export":
                    return self._send(200, None, f["data"])
                if q.get("alt") == ["media"]:
                    return self._send(200, None, f["data"])
                self._send(200, {"id": f["id"], "mimeType": f["mimeType"]})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def put(self, fid: str, name: str, mime: str, data: bytes = b"", parent: str = ROOT, modified: str = "t1") -> None:
        self.files[fid] = {
            "id": fid,
            "name": name,
            "mimeType": mime,
            "modifiedTime": modified,
            "size": str(len(data)),
            "parent": parent,
            "data": data,
        }

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def google() -> Iterator[FakeGoogle]:
    g = FakeGoogle()
    yield g
    g.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], google: FakeGoogle) -> None:
        self.db, self.pool, self.google = db, pool, google
        self.ids = db.pipeline()
        self.processor = DriveProcessor(
            pool,
            FakeEmbedder(16),
            encryption_key=KEY_B64,
            allow_private_hosts=True,
            api_url=google.base,
            token_url=f"{google.base}/token",
            pause=0,
        )
        self.credential_id = self.credential({"client_email": EMAIL, "private_key": PEM})

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'google_drive', %s, now())",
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
            source_type="GOOGLE_DRIVE",
            source_config={"folder_id": ROOT, **(config or {})},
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
def env(db: Factory, pool: ConnectionPool[Any], google: FakeGoogle) -> Env:
    return Env(db, pool, google)


def test_docs_files_and_subfolders_are_indexed(env: Env) -> None:
    g = env.google
    g.put("d1", "Policy", DOC, b"Refunds within 30 days.")
    g.put("f1", "notes.md", "text/markdown", b"# Notes\n\nSome text.")
    g.put("sub", "Archive", FOLDER)
    g.put("f2", "deep.txt", "text/plain", b"deep content", parent="sub")
    g.put("s1", "Budget", SHEET, b"a,b\n1,2")
    counters = env.sync()
    assert (counters["discovered"], counters["indexed"]) == (4, 4)
    assert env.searchable() == {"d1": "Policy", "f1": "notes.md", "f2": "deep.txt", "s1": "Budget"}
    assert g.token_requests == 1


def test_unchanged_files_are_not_downloaded_again(env: Env) -> None:
    env.google.put("f1", "a.txt", "text/plain", b"alpha")
    env.google.put("f2", "b.txt", "text/plain", b"beta")
    env.sync()
    env.google.calls.clear()
    env.google.put("f2", "b.txt", "text/plain", b"beta changed", modified="t2")
    counters = env.sync()
    assert (counters["skipped"], counters["indexed"]) == (1, 1)
    downloads = [c for c in env.google.calls if "alt=media" in c]
    assert len(downloads) == 1 and "/f2" in downloads[0]


def test_files_that_leave_the_folder_leave_the_index(env: Env) -> None:
    env.google.put("f1", "a.txt", "text/plain", b"alpha")
    env.google.put("f2", "b.txt", "text/plain", b"beta")
    env.sync()
    del env.google.files["f1"]
    assert env.sync()["deleted"] == 1
    assert env.searchable() == {"f2": "b.txt"}


def test_unsupported_and_empty_files_are_skipped_and_broken_ones_counted(env: Env) -> None:
    env.google.put("i1", "photo.png", "image/png", b"\x89PNG")
    env.google.put("e1", "empty.txt", "text/plain", b"   ")
    env.google.put("p1", "broken.pdf", "application/pdf", b"not a pdf")
    counters = env.sync()
    assert counters["indexed"] == 0 and counters["failed"] == 1 and counters["skipped"] == 2


def test_a_file_that_starts_failing_keeps_its_old_version(env: Env) -> None:
    env.google.put("p1", "doc.txt", "text/plain", b"fine")
    env.sync()
    env.google.put("p1", "doc.pdf", "application/pdf", b"corrupted", modified="t2")
    env.sync()
    assert "p1" in env.searchable()


def test_file_limit_fails_without_deleting(env: Env) -> None:
    for i in range(3):
        env.google.put(f"f{i}", f"{i}.txt", "text/plain", b"x y z")
    env.sync()
    with pytest.raises(ConfigError) as exc:
        env.sync(config={"max_files": 2})
    assert exc.value.code == "file_limit_exceeded"
    assert len(env.searchable()) == 3


def test_listing_pages_through_many_files(env: Env) -> None:
    for i in range(120):
        env.google.put(f"f{i:03d}", f"{i}.txt", "text/plain", f"text {i}".encode())
    assert env.sync()["indexed"] == 120


def test_a_key_google_rejects_is_an_auth_error(env: Env) -> None:
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = other.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=env.credential({"client_email": EMAIL, "private_key": pem}))
    assert exc.value.code == "drive_auth_failed"


def test_credential_and_config_problems(env: Env) -> None:
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"
    with pytest.raises(ConfigError):
        env.sync(credential_id=env.credential({"client_email": EMAIL}))
    with pytest.raises(ConfigError):
        env.sync(config={"folder_id": "bad id!"})


@pytest.mark.parametrize(("status", "error"), [(403, AuthError), (429, TransientError), (503, TransientError)])
def test_drive_error_statuses_map_to_job_errors(env: Env, status: int, error: type[Exception]) -> None:
    env.google.status = status
    with pytest.raises(error):
        env.sync()


def test_unreachable_google_is_retryable(env: Env) -> None:
    env.google.close()
    with pytest.raises(TransientError):
        env.sync()


def test_connection_test_checks_the_folder_without_indexing(env: Env) -> None:
    assert env.processor.test(env.job()) == {"ok": 1, "sample_files": 0, "has_more": 0}
    for i in range(12):
        env.google.put(f"f{i:03d}", f"{i}.txt", "text/plain", b"x")
    assert env.processor.test(env.job()) == {"ok": 1, "sample_files": 10, "has_more": 1}
    assert env.searchable() == {}
    env.google.put("file999", "file.txt", "text/plain", b"x")
    with pytest.raises(ConfigError) as exc:
        env.processor.test(env.job(config={"folder_id": "file999"}))
    assert exc.value.code == "not_a_folder"


def test_a_connected_google_account_needs_no_service_account(env: Env) -> None:
    env.google.put("d1", "Policy", DOC, b"Refunds within 30 days.")
    credential_id = env.credential(
        {"oauth": True, "token": "good-token", "refresh_token": "r", "expires_at": 9_999_999_999}
    )
    assert env.sync(credential_id=credential_id)["indexed"] == 1
    assert env.google.token_requests == 0  # the user's own access token is used as it is
    env.processor.test(env.job(credential_id=credential_id))
