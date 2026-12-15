"""Syncs GitHub repositories into the index, read-only: documentation files, and issues and pull requests.

The customer gives a token (a fine-grained personal access token with read access to Contents, Issues and
Pull requests is enough) and a list of `owner/name` repositories. For each repository:

* docs: Markdown and text files on the default branch (found through the git tree, so a run costs one
  listing plus one read per changed file; a file whose blob id is unchanged is not read again);
* issues: issues and pull requests with their comments (a run lists them, and only reads the comments of
  those whose updated time changed).

Items that disappear (deleted files, transferred or deleted issues, repositories removed from the config)
leave the index. Listings over the item limit fail the run, so a partial read never deletes data.
"""

from __future__ import annotations

import base64
import json
import re
import time
from typing import Any
from urllib.parse import quote

import httpx
import structlog

from .chunking import Block
from .confluence_processor import parse_base_url
from .errors import ConfigError, TransientError
from .extractors import ItemError, extract
from .http_json import read_body, request_json
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .rest_processor import build_client
from .row_sync import RowSyncBase

log = structlog.get_logger()

GITHUB_URL = "https://api.github.com"
DEFAULT_MAX_ITEMS = 5_000
MAX_REPOS = 50
MAX_FILE_BYTES = 1024 * 1024
MAX_COMMENTS = 100
PER_PAGE = 100
INCLUDES = ("docs", "issues")
_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_DOC_SUFFIXES = {".md": ".md", ".mdx": ".md", ".markdown": ".md", ".txt": ".txt", ".rst": ".txt"}
_SKIPPED_DIRS = ("node_modules/", "vendor/", "dist/", "build/", ".git/", "third_party/")


def parse_config(raw: dict[str, Any], *, allow_insecure: bool) -> tuple[str, list[str], tuple[str, ...], int]:
    repos = raw.get("repos")
    if raw.get("all_repos") is True and not repos:
        repos = []  # resolved at run time from the connected account
    elif (
        not isinstance(repos, list)
        or not repos
        or len(repos) > MAX_REPOS
        or not all(isinstance(r, str) and _REPO.match(r) for r in repos)
    ):
        raise ConfigError(f"repos must be 1 to {MAX_REPOS} names like owner/name", code="invalid_repos")
    include = raw.get("include", list(INCLUDES))
    if not isinstance(include, list) or not include or not all(i in INCLUDES for i in include):
        raise ConfigError("include must list docs and/or issues", code="invalid_include")
    api = parse_base_url(raw.get("api_url") or GITHUB_URL, allow_insecure=allow_insecure)
    return (
        api,
        list(dict.fromkeys(repos)),
        tuple(dict.fromkeys(include)),
        int(raw.get("max_items") or DEFAULT_MAX_ITEMS),
    )


def doc_suffix(path: str) -> str | None:
    lower = path.lower()
    if any(lower.startswith(d) or f"/{d}" in lower for d in _SKIPPED_DIRS):
        return None
    for suffix, mapped in _DOC_SUFFIXES.items():
        if lower.endswith(suffix):
            return mapped
    return None


def markdown_blocks(text: str) -> list[Block]:
    try:
        return extract(text.encode(), "body.md").blocks
    except ItemError:
        return []


class GithubProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def __init__(self, *args: Any, pause: float = 0.05, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.pause = pause

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        api, repos, include, max_items = parse_config(job.source_config or {}, allow_insecure=self.allow_private_hosts)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        token = self._token(job)
        all_repos = (job.source_config or {}).get("all_repos") is True and not repos
        seen: set[str] = set()

        with (
            self.pool.connection() as conn,
            build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client,
        ):
            if all_repos:
                repos = self._account_repos(client, api)
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            for repo in repos:
                if "docs" in include:
                    self._docs(client, api, repo, indexer, scope, known, counters, seen, max_items)
                    report("NORMALIZING", counters)
                if "issues" in include:
                    self._issues(client, api, repo, indexer, scope, known, counters, seen, max_items)
                    report("NORMALIZING", counters)

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(conn, job, "github", {"repos": len(repos)}, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        api, repos, _, _ = parse_config(job.source_config or {}, allow_insecure=self.allow_private_hosts)
        token = self._token(job)
        with build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client:
            if (job.source_config or {}).get("all_repos") is True and not repos:
                repos = self._account_repos(client, api)
            for repo in repos:
                self._get(client, f"{api}/repos/{repo}", {})
        return {"ok": 1, "repos_checked": len(repos)}

    # -- docs -----------------------------------------------------------------------------------------------

    def _docs(
        self,
        client: httpx.Client,
        api: str,
        repo: str,
        indexer: Indexer,
        scope: Scope,
        known: dict[str, dict[str, Any]],
        counters: Counters,
        seen: set[str],
        max_items: int,
    ) -> None:
        meta = self._get(client, f"{api}/repos/{repo}", {})
        branch = str(meta.get("default_branch") or "")
        if not branch:
            return  # an empty repository has no files
        tree = self._get(client, f"{api}/repos/{repo}/git/trees/{quote(branch, safe='')}", {"recursive": "1"})
        if tree.get("truncated"):
            raise ConfigError(f"{repo} has too many files to list", code="tree_truncated")
        files = [
            t
            for t in tree.get("tree", [])
            if isinstance(t, dict)
            and t.get("type") == "blob"
            and isinstance(t.get("path"), str)
            and doc_suffix(t["path"])
            and int(t.get("size") or 0) <= MAX_FILE_BYTES
        ]
        for entry in files:
            counters["discovered"] += 1
            if counters["discovered"] > max_items:
                raise ConfigError(f"More than {max_items} items to index", code="item_limit_exceeded")
            path, sha = str(entry["path"]), str(entry["sha"])
            external_id = f"{repo}:file:{path}"
            seen.add(external_id)
            previous = known.get(external_id)
            if previous and previous.get("gh_sha") == sha and previous.get("model_id") == self.embedder.model_id:
                counters["skipped"] += 1
                continue
            blob = self._get(client, f"{api}/repos/{repo}/git/blobs/{sha}", {})
            try:
                raw = base64.b64decode(str(blob.get("content", "")))
                body = extract(raw, f"file{doc_suffix(path)}").blocks
            except (ItemError, ValueError):
                counters["skipped"] += 1
                seen.discard(external_id)
                continue
            self.index_row(
                indexer,
                scope,
                {},
                counters,
                external_id,
                [Block(f"{repo}/{path}", "heading", level=1), *body],
                extra_version={"gh_sha": sha},
            )

    # -- issues and pull requests ---------------------------------------------------------------------------

    def _issues(
        self,
        client: httpx.Client,
        api: str,
        repo: str,
        indexer: Indexer,
        scope: Scope,
        known: dict[str, dict[str, Any]],
        counters: Counters,
        seen: set[str],
        max_items: int,
    ) -> None:
        for page in range(1, 10_000):
            data = self._get_list(
                client,
                f"{api}/repos/{repo}/issues",
                {"state": "all", "per_page": str(PER_PAGE), "page": str(page), "sort": "created", "direction": "asc"},
            )
            for item in data:
                counters["discovered"] += 1
                if counters["discovered"] > max_items:
                    raise ConfigError(f"More than {max_items} items to index", code="item_limit_exceeded")
                number = int(item["number"])
                external_id = f"{repo}:issue:{number}"
                seen.add(external_id)
                updated = str(item.get("updated_at", ""))
                previous = known.get(external_id)
                if (
                    previous
                    and previous.get("gh_updated") == updated
                    and previous.get("model_id") == self.embedder.model_id
                ):
                    counters["skipped"] += 1
                    continue
                kind = "Pull request" if item.get("pull_request") else "Issue"
                title = f"{repo}#{number} {item.get('title', '')}".strip()
                blocks = [Block(title, "heading", level=1), Block(f"{kind}, {item.get('state', '')}")]
                blocks += markdown_blocks(str(item.get("body") or ""))
                if int(item.get("comments") or 0) > 0:
                    for comment in self._get_list(
                        client, f"{api}/repos/{repo}/issues/{number}/comments", {"per_page": str(MAX_COMMENTS)}
                    ):
                        who = (comment.get("user") or {}).get("login", "someone")
                        text = " ".join(b.text for b in markdown_blocks(str(comment.get("body") or "")))
                        if text:
                            blocks.append(Block(f"@{who}: {text}"))
                self.index_row(indexer, scope, {}, counters, external_id, blocks, extra_version={"gh_updated": updated})
            if len(data) < PER_PAGE:
                return

    # -- helpers --------------------------------------------------------------------------------------------

    def _account_repos(self, client: httpx.Client, api: str) -> list[str]:
        """The repositories the connected account can read, most recently pushed first (no names were typed in)."""
        found = self._get_list(
            client,
            f"{api}/user/repos",
            {"per_page": str(MAX_REPOS), "sort": "pushed", "affiliation": "owner,collaborator,organization_member"},
        )
        names = [r["full_name"] for r in found if isinstance(r.get("full_name"), str) and not r.get("archived")]
        names = [n for n in names if _REPO.match(n)][:MAX_REPOS]
        if not names:
            raise ConfigError("This GitHub account has no repositories to index", code="no_repos")
        return names

    def _token(self, job: ClaimedJob) -> str:
        secret = self.load_credential(job, required=True)
        token = secret.get("token")
        if not isinstance(token, str) or not token:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
        return token

    @staticmethod
    def _headers(token: str) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ingest-worker",
        }

    def _get(self, client: httpx.Client, url: str, params: dict[str, str]) -> dict[str, Any]:
        time.sleep(self.pause)
        return request_json(client, "GET", url, "GitHub", params=params)

    def _get_list(self, client: httpx.Client, url: str, params: dict[str, str]) -> list[dict[str, Any]]:
        time.sleep(self.pause)
        # List endpoints return a JSON array; wrap it so the shared helper can stay object-only.
        body = read_body(client, "GET", url, "GitHub", params=params)
        try:
            parsed = json.loads(body)
        except ValueError as err:
            raise TransientError("GitHub returned an unreadable response", code="github_bad_response") from err
        if not isinstance(parsed, list):
            raise TransientError("GitHub returned an unexpected response", code="github_bad_response")
        return [p for p in parsed if isinstance(p, dict)]
