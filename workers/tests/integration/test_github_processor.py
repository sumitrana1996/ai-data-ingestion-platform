"""GitHub sync end to end against a local fake of the GitHub REST API and real Postgres."""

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

from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.github_processor import GithubProcessor
from ingest_worker.queue import ClaimedJob

from ..conftest import Factory
from .test_s3_processor import KEY_B64, encrypt

TOKEN = "ghp_testtoken123"  # noqa: S105


class FakeGithub:
    def __init__(self) -> None:
        self.repos: dict[str, dict[str, Any]] = {}
        self.status = 200
        self.rate_limited = False
        self.truncated = False
        self.calls: list[str] = []
        self.headers_seen: list[dict[str, str]] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, payload: Any, status: int = 200, headers: dict[str, str] | None = None) -> None:
                raw = json.dumps(payload).encode()
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                q = {k: v[0] for k, v in parse_qs(url.query).items()}
                api.calls.append(self.path)
                api.headers_seen.append({k.lower(): v for k, v in self.headers.items()})
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    return self._send({}, 401)
                if api.rate_limited:
                    return self._send({}, 403, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "0"})
                if api.status != 200:
                    return self._send({}, api.status)
                parts = url.path.strip("/").split("/")  # repos/owner/name/...
                repo = api.repos.get(f"{parts[1]}/{parts[2]}") if len(parts) >= 3 else None
                if repo is None:
                    return self._send({}, 404)
                rest = parts[3:]
                if not rest:
                    return self._send({"default_branch": repo["branch"]})
                if rest[:2] == ["git", "trees"]:
                    tree = [
                        {"type": "blob", "path": p, "sha": f["sha"], "size": len(f["data"])}
                        for p, f in repo["files"].items()
                    ]
                    return self._send({"tree": tree, "truncated": api.truncated})
                if rest[:2] == ["git", "blobs"]:
                    for f in repo["files"].values():
                        if f["sha"] == rest[2]:
                            return self._send({"content": base64.b64encode(f["data"]).decode(), "encoding": "base64"})
                    return self._send({}, 404)
                if rest == ["issues"]:
                    page, size = int(q["page"]), int(q["per_page"])
                    rows = repo["issues"]
                    return self._send(
                        [
                            {k: v for k, v in i.items() if k != "_comments"}
                            for i in rows[(page - 1) * size : page * size]
                        ]
                    )
                if rest[0] == "issues" and rest[2:] == ["comments"]:
                    issue = next(i for i in repo["issues"] if str(i["number"]) == rest[1])
                    return self._send(issue.get("_comments", []))
                self._send({}, 404)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def repo(self, name: str, branch: str = "main") -> None:
        self.repos[name] = {"branch": branch, "files": {}, "issues": []}

    def file(self, repo: str, path: str, text: str, sha: str | None = None) -> None:
        data = text.encode()
        self.repos[repo]["files"][path] = {"sha": sha or uuid.uuid4().hex, "data": data}

    def issue(self, repo: str, number: int, title: str, body: str, updated: str = "u1", **extra: Any) -> None:
        rows = [i for i in self.repos[repo]["issues"] if i["number"] != number]
        rows.append(
            {
                "number": number,
                "title": title,
                "body": body,
                "state": "open",
                "updated_at": updated,
                "comments": 0,
                **extra,
            }
        )
        self.repos[repo]["issues"] = sorted(rows, key=lambda i: i["number"])

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def gh() -> Iterator[FakeGithub]:
    g = FakeGithub()
    yield g
    g.close()


class Env:
    def __init__(self, db: Factory, pool: ConnectionPool[Any], gh: FakeGithub) -> None:
        self.db, self.pool, self.gh = db, pool, gh
        self.ids = db.pipeline()
        self.processor = GithubProcessor(
            pool, FakeEmbedder(16), encryption_key=KEY_B64, allow_private_hosts=True, pause=0
        )
        self.credential_id = self.credential({"token": TOKEN})

    def credential(self, secret: dict[str, Any]) -> str:
        cid = str(uuid.uuid4())
        self.db.conn.execute(
            "INSERT INTO connector_credentials (id, organization_id, provider, encrypted_secret, updated_at)"
            " VALUES (%s, %s, 'github', %s, now())",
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
            source_type="GITHUB",
            source_config={"repos": ["acme/app"], "api_url": self.gh.base, **(config or {})},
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
def env(db: Factory, pool: ConnectionPool[Any], gh: FakeGithub) -> Env:
    e = Env(db, pool, gh)
    gh.repo("acme/app")
    return e


def test_docs_and_issues_are_indexed_and_code_files_ignored(env: Env) -> None:
    g = env.gh
    g.file("acme/app", "README.md", "# App\n\nHow to run the app.")
    g.file("acme/app", "docs/guide.md", "# Guide\n\nDeep guide text.")
    g.file("acme/app", "src/main.py", "print('no')")
    g.file("acme/app", "node_modules/x/README.md", "# vendored")
    g.issue("acme/app", 1, "Crash on start", "It crashes when **launched**.")
    g.issue("acme/app", 2, "Add dark mode", "Please.", pull_request={"url": "x"})
    counters = env.sync()
    assert counters["indexed"] == 4
    assert set(env.titles()) == {
        "acme/app:file:README.md",
        "acme/app:file:docs/guide.md",
        "acme/app:issue:1",
        "acme/app:issue:2",
    }
    assert env.titles()["acme/app:issue:1"] == "acme/app#1 Crash on start"
    assert "Pull request" in env.text()
    assert "node_modules" not in " ".join(env.titles())


def test_comments_are_included_and_token_headers_sent(env: Env) -> None:
    env.gh.issue(
        "acme/app", 1, "Bug", "Body text.", comments=1, _comments=[{"user": {"login": "ana"}, "body": "Fixed in main."}]
    )
    env.sync()
    assert "@ana: Fixed in main." in env.text()
    sent = env.gh.headers_seen[0]
    assert sent["authorization"] == f"Bearer {TOKEN}" and sent["user-agent"] and "x-github-api-version" in sent


def test_unchanged_files_and_issues_are_not_read_again(env: Env) -> None:
    g = env.gh
    g.file("acme/app", "README.md", "# App\n\nv1", sha="sha1")
    g.file("acme/app", "b.md", "# B\n\nstays", sha="shaB")
    g.issue("acme/app", 1, "Bug", "Body", comments=1, _comments=[{"user": {"login": "x"}, "body": "c"}])
    env.sync()
    g.calls.clear()
    g.file("acme/app", "README.md", "# App\n\nv2 changed", sha="sha2")
    counters = env.sync()
    assert (counters["indexed"], counters["skipped"]) == (1, 2)
    assert [c for c in g.calls if "/git/blobs/" in c] == ["/repos/acme/app/git/blobs/sha2"]
    assert not any("/comments" in c for c in g.calls)


def test_updated_issues_are_reindexed(env: Env) -> None:
    env.gh.issue("acme/app", 1, "Bug", "old body")
    env.sync()
    env.gh.issue("acme/app", 1, "Bug", "new body", updated="u2")
    assert env.sync()["indexed"] == 1
    assert "new body" in env.text()


def test_deleted_files_and_removed_repos_leave_the_index(env: Env) -> None:
    g = env.gh
    g.repo("acme/other")
    g.file("acme/app", "a.md", "# A\n\ntext a")
    g.file("acme/other", "b.md", "# B\n\ntext b")
    env.sync(config={"repos": ["acme/app", "acme/other"]})
    assert len(env.titles()) == 2
    del g.repos["acme/app"]["files"]["a.md"]
    assert env.sync(config={"repos": ["acme/app", "acme/other"]})["deleted"] == 1
    assert env.sync()["deleted"] == 1  # acme/other dropped from the config
    assert env.titles() == {}


def test_include_limits_what_is_read(env: Env) -> None:
    env.gh.file("acme/app", "README.md", "# App\n\ntext")
    env.gh.issue("acme/app", 1, "Bug", "Body")
    env.sync(config={"include": ["issues"]})
    assert list(env.titles()) == ["acme/app:issue:1"]
    assert not any("/git/" in c for c in env.gh.calls)


def test_issue_listing_pages_through_everything(env: Env) -> None:
    for n in range(1, 131):
        env.gh.issue("acme/app", n, f"Issue {n}", f"body {n}")
    assert env.sync(config={"include": ["issues"]})["indexed"] == 130


def test_item_limit_and_truncated_trees_fail_without_deleting(env: Env) -> None:
    for n in range(1, 4):
        env.gh.issue("acme/app", n, f"Issue {n}", "body")
    env.sync(config={"include": ["issues"]})
    with pytest.raises(ConfigError) as exc:
        env.sync(config={"include": ["issues"], "max_items": 2})
    assert exc.value.code == "item_limit_exceeded"
    env.gh.truncated = True
    with pytest.raises(ConfigError) as exc2:
        env.sync()
    assert exc2.value.code == "tree_truncated"
    assert len(env.titles()) == 3


def test_empty_repo_and_binary_docs_are_tolerated(env: Env) -> None:
    env.gh.repos["acme/app"]["branch"] = ""
    assert env.sync(config={"include": ["docs"]})["discovered"] == 0
    env.gh.repos["acme/app"]["branch"] = "main"
    env.gh.file("acme/app", "empty.md", "   ")
    counters = env.sync(config={"include": ["docs"]})
    assert (counters["indexed"], counters["skipped"]) == (0, 1)


@pytest.mark.parametrize(
    ("status", "kind"), [(401, AuthError), (403, AuthError), (429, TransientError), (503, TransientError)]
)
def test_statuses_map_to_job_errors(env: Env, status: int, kind: type[Exception]) -> None:
    env.gh.status = status
    with pytest.raises(kind):
        env.sync()


def test_rate_limit_is_retryable_not_an_auth_error(env: Env) -> None:
    env.gh.rate_limited = True
    with pytest.raises(TransientError) as exc:
        env.sync()
    assert exc.value.code == "github_rate_limited"


def test_unknown_repo_wrong_token_and_bad_credentials(env: Env) -> None:
    with pytest.raises(ConfigError):
        env.sync(config={"repos": ["acme/missing"]})
    with pytest.raises(AuthError):
        env.sync(credential_id=env.credential({"token": "ghp_wrong"}))
    with pytest.raises(AuthError) as exc:
        env.sync(credential_id=None)
    assert exc.value.code == "credential_missing"
    with pytest.raises(ConfigError):
        env.sync(credential_id=env.credential({}))
    with pytest.raises(ConfigError):
        env.sync(config={"repos": []})


def test_unreachable_github_is_retryable(env: Env) -> None:
    env.gh.close()
    with pytest.raises(TransientError):
        env.sync()


def test_connection_test_checks_each_repo_without_indexing(env: Env) -> None:
    env.gh.file("acme/app", "README.md", "# App\n\ntext")
    assert env.processor.test(env.job()) == {"ok": 1, "repos_checked": 1}
    assert env.titles() == {}
    with pytest.raises(ConfigError):
        env.processor.test(env.job(config={"repos": ["acme/missing"]}))


def test_all_repos_config_is_accepted_without_names() -> None:
    from ingest_worker.github_processor import parse_config

    _, repos, _, _ = parse_config({"repos": [], "all_repos": True}, allow_insecure=False)
    assert repos == []
