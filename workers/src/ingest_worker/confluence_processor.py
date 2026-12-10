"""Syncs Confluence Cloud pages into the index. Each current page becomes one document.

The customer gives the site address (for example https://acme.atlassian.net/wiki), an account email and an
API token, and optionally a list of space keys. A run lists the pages with their version numbers, skips the
ones whose version and embedding model are unchanged (no body read, no embeddings), reads the body of the
rest, and removes pages that are gone or no longer visible to the account. Reads only; nothing is written
to Confluence. A listing that exceeds `max_pages` fails the run, so a partial read never deletes data.
"""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import quote, urlsplit

import httpx
import structlog

from .chunking import Block
from .errors import ConfigError
from .extractors import ItemError, extract
from .http_json import request_json
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .rest_processor import build_client
from .row_sync import RowSyncBase

log = structlog.get_logger()

DEFAULT_MAX_PAGES = 5_000
LIST_LIMIT = 100
MAX_SPACES = 50


def parse_base_url(raw: Any, *, allow_insecure: bool) -> str:
    parts = urlsplit(raw) if isinstance(raw, str) else None
    if not parts or not parts.hostname or parts.scheme not in ("https", "http"):
        raise ConfigError("Source needs a valid https site address", code="invalid_url")
    if parts.scheme == "http" and not allow_insecure:
        raise ConfigError("The site address must use https", code="insecure_url")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ConfigError("The site address must not contain credentials or a query", code="invalid_url")
    return f"{parts.scheme}://{parts.netloc}{parts.path.rstrip('/')}"


def space_keys(raw: Any) -> list[str]:
    if raw in (None, []):
        return []
    if not isinstance(raw, list) or len(raw) > MAX_SPACES or not all(isinstance(k, str) and k.strip() for k in raw):
        raise ConfigError(f"space_keys must be up to {MAX_SPACES} space keys", code="invalid_space_keys")
    return [k.strip() for k in raw]


def page_blocks(title: str, storage_html: str) -> list[Block]:
    """Converts a page's storage-format body to blocks, with the title first. Empty pages give no blocks."""
    try:
        body = extract(storage_html.encode(), "page.html").blocks
    except ItemError:
        return []
    return [Block(title or "Untitled", kind="heading", level=1), *body]


class ConfluenceProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def __init__(self, *args: Any, pause: float = 0.1, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.pause = pause

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = job.source_config or {}
        base = parse_base_url(config.get("base_url"), allow_insecure=self.allow_private_hosts)
        spaces = space_keys(config.get("space_keys"))
        max_pages = int(config.get("max_pages") or DEFAULT_MAX_PAGES)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        auth = self._auth(job)
        seen: set[str] = set()

        with self.pool.connection() as conn, self._client(auth) as client:
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            for page in self._pages(client, base, spaces):
                counters["discovered"] += 1
                if counters["discovered"] > max_pages:
                    raise ConfigError(f"More than {max_pages} pages are visible", code="page_limit_exceeded")
                page_id = str(page["id"])
                version = str((page.get("version") or {}).get("number", ""))
                seen.add(page_id)
                previous = known.get(page_id)
                if (
                    previous
                    and previous.get("confluence_version") == version
                    and previous.get("model_id") == self.embedder.model_id
                ):
                    counters["skipped"] += 1
                    continue
                blocks = self._read(client, base, page)
                if len(blocks) < 2:
                    counters["skipped"] += 1
                    seen.discard(page_id)
                    continue
                self.index_row(
                    indexer, scope, {}, counters, page_id, blocks, extra_version={"confluence_version": version}
                )
                report("NORMALIZING", counters)

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(conn, job, "confluence", {"pages": counters["discovered"]}, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        config = job.source_config or {}
        base = parse_base_url(config.get("base_url"), allow_insecure=self.allow_private_hosts)
        spaces = space_keys(config.get("space_keys"))
        auth = self._auth(job)
        with self._client(auth) as client:
            data = self._list(client, base, spaces[0] if spaces else None, 0, limit=10)
        results = data.get("results", [])
        return {"ok": 1, "sample_pages": len(results), "has_more": 1 if len(results) >= 10 else 0}

    # -- helpers --------------------------------------------------------------------------------------------

    def _auth(self, job: ClaimedJob) -> httpx.BasicAuth:
        secret = self.load_credential(job, required=True)
        email, token = secret.get("email"), secret.get("api_token")
        if not isinstance(email, str) or not email or not isinstance(token, str) or not token:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
        return httpx.BasicAuth(email, token)

    def _client(self, auth: httpx.BasicAuth) -> httpx.Client:
        return build_client(allow_private=self.allow_private_hosts, headers={"Accept": "application/json"}, auth=auth)

    def _pages(self, client: httpx.Client, base: str, spaces: list[str]) -> Any:
        targets: list[str | None] = [*spaces] if spaces else [None]
        for space in targets:
            start = 0
            while True:
                data = self._list(client, base, space, start)
                results = [p for p in data.get("results", []) if isinstance(p, dict) and p.get("id")]
                yield from results
                if len(data.get("results", [])) < LIST_LIMIT:
                    break
                start += LIST_LIMIT

    def _list(
        self, client: httpx.Client, base: str, space: str | None, start: int, limit: int = LIST_LIMIT
    ) -> dict[str, Any]:
        params = {"type": "page", "status": "current", "expand": "version", "limit": str(limit), "start": str(start)}
        if space:
            params["spaceKey"] = space
        return self._get(client, f"{base}/rest/api/content", params)

    def _read(self, client: httpx.Client, base: str, page: dict[str, Any]) -> list[Block]:
        data = self._get(
            client, f"{base}/rest/api/content/{quote(str(page['id']), safe='')}", {"expand": "body.storage"}
        )
        storage = ((data.get("body") or {}).get("storage") or {}).get("value")
        title = str(data.get("title") or page.get("title") or "")
        return page_blocks(title, storage) if isinstance(storage, str) else []

    def _get(self, client: httpx.Client, url: str, params: dict[str, str]) -> dict[str, Any]:
        time.sleep(self.pause)
        return request_json(client, "GET", url, "Confluence", params=params)
