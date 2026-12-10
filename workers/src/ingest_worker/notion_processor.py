"""Syncs the Notion pages shared with an integration into the index. Each page becomes one document.

The customer creates an internal integration in Notion, shares pages or databases with it, and gives us
the integration token. A run lists every shared page, skips pages whose last-edited time and embedding
model are unchanged (so unchanged pages cost no block reads and no embeddings), and reads the blocks of
the rest. Pages that are no longer shared, or were archived, leave the index.

Notion allows about three requests per second per integration; the processor paces itself and treats
HTTP 429 as a retryable error that honours Retry-After.
"""

from __future__ import annotations

import json
import time
from typing import Any

import httpx
import structlog

from .chunking import Block
from .errors import ConfigError, TransientError
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .rest_processor import MAX_RESPONSE_BYTES, build_client, map_http_status
from .row_sync import RowSyncBase

log = structlog.get_logger()

NOTION_URL = "https://api.notion.com"
NOTION_VERSION = "2022-06-28"
DEFAULT_MAX_PAGES = 5_000
MAX_DEPTH = 5
MAX_BLOCKS_PER_PAGE = 5_000
_TEXT_BLOCKS = {
    "paragraph": "paragraph",
    "bulleted_list_item": "paragraph",
    "numbered_list_item": "paragraph",
    "to_do": "paragraph",
    "toggle": "paragraph",
    "quote": "paragraph",
    "callout": "paragraph",
    "code": "paragraph",
    "heading_1": "heading",
    "heading_2": "heading",
    "heading_3": "heading",
}
_HEADING_LEVEL = {"heading_1": 1, "heading_2": 2, "heading_3": 3}


def rich_text(items: Any) -> str:
    if not isinstance(items, list):
        return ""
    return "".join(str(i.get("plain_text", "")) for i in items if isinstance(i, dict)).strip()


def page_title(page: dict[str, Any]) -> str:
    props = page.get("properties")
    if isinstance(props, dict):
        for prop in props.values():
            if isinstance(prop, dict) and prop.get("type") == "title":
                return rich_text(prop.get("title"))
    return ""


def blocks_to_text_blocks(blocks: list[dict[str, Any]]) -> list[Block]:
    out: list[Block] = []
    for b in blocks:
        kind = b.get("type")
        if not isinstance(kind, str) or kind not in _TEXT_BLOCKS:
            continue
        body = b.get(kind)
        if not isinstance(body, dict):
            continue
        text = rich_text(body.get("rich_text"))
        if not text:
            continue
        if kind == "to_do":
            text = ("[x] " if body.get("checked") else "[ ] ") + text
        out.append(Block(text, kind=_TEXT_BLOCKS[kind], level=_HEADING_LEVEL.get(kind, 1)))
    return out


class NotionProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def __init__(self, *args: Any, base_url: str = NOTION_URL, pause: float = 0.34, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.base_url = base_url
        self.pause = pause

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        max_pages = int((job.source_config or {}).get("max_pages") or DEFAULT_MAX_PAGES)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        token = self._token(job)
        seen: set[str] = set()

        with (
            self.pool.connection() as conn,
            build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client,
        ):
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            for page in self._shared_pages(client):
                if page.get("archived") or page.get("in_trash"):
                    continue
                counters["discovered"] += 1
                if counters["discovered"] > max_pages:
                    raise ConfigError(
                        f"More than {max_pages} pages are shared with the integration", code="page_limit_exceeded"
                    )
                page_id = str(page["id"])
                seen.add(page_id)
                edited = str(page.get("last_edited_time", ""))
                previous = known.get(page_id)
                if previous and previous.get("edited") == edited and previous.get("model_id") == self.embedder.model_id:
                    counters["skipped"] += 1
                    continue
                blocks = self._page_blocks(client, page)
                if not blocks:
                    counters["skipped"] += 1
                    seen.discard(page_id)
                    continue
                self.index_row(indexer, scope, {}, counters, page_id, blocks, extra_version={"edited": edited})
                report("NORMALIZING", counters)

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(conn, job, "notion", {"pages": counters["discovered"]}, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        token = self._token(job)
        with build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client:
            first = self._post(
                client, "/v1/search", {"page_size": 10, "filter": {"property": "object", "value": "page"}}
            )
        results = first.get("results", [])
        return {"ok": 1, "sample_pages": len(results), "has_more": 1 if first.get("has_more") else 0}

    # -- helpers --------------------------------------------------------------------------------------------

    def _token(self, job: ClaimedJob) -> str:
        secret = self.load_credential(job, required=True)
        token = secret.get("token")
        if not isinstance(token, str) or not token:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
        return token

    @staticmethod
    def _headers(token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}", "Notion-Version": NOTION_VERSION, "Accept": "application/json"}

    def _shared_pages(self, client: httpx.Client) -> Any:
        cursor: str | None = None
        while True:
            body: dict[str, Any] = {"page_size": 100, "filter": {"property": "object", "value": "page"}}
            if cursor:
                body["start_cursor"] = cursor
            data = self._post(client, "/v1/search", body)
            yield from (p for p in data.get("results", []) if isinstance(p, dict) and p.get("id"))
            if not data.get("has_more") or not data.get("next_cursor"):
                return
            cursor = str(data["next_cursor"])

    def _page_blocks(self, client: httpx.Client, page: dict[str, Any]) -> list[Block]:
        title = page_title(page) or "Untitled"
        collected: list[Block] = [Block(title, kind="heading", level=1)]
        remaining = [MAX_BLOCKS_PER_PAGE]
        self._walk(client, str(page["id"]), 0, collected, remaining)
        return collected if len(collected) > 1 else []

    def _walk(self, client: httpx.Client, block_id: str, depth: int, out: list[Block], remaining: list[int]) -> None:
        cursor: str | None = None
        while remaining[0] > 0:
            params = {"page_size": "100", **({"start_cursor": cursor} if cursor else {})}
            data = self._get(client, f"/v1/blocks/{block_id}/children", params)
            results = [b for b in data.get("results", []) if isinstance(b, dict)]
            for block in results:
                remaining[0] -= 1
                out.extend(blocks_to_text_blocks([block]))
                if block.get("has_children") and depth < MAX_DEPTH and block.get("type") != "child_page":
                    self._walk(client, str(block["id"]), depth + 1, out, remaining)
            if not data.get("has_more") or not data.get("next_cursor"):
                return
            cursor = str(data["next_cursor"])

    def _post(self, client: httpx.Client, path: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request(client, "POST", path, json=body)

    def _get(self, client: httpx.Client, path: str, params: dict[str, str]) -> dict[str, Any]:
        return self._request(client, "GET", path, params=params)

    def _request(self, client: httpx.Client, method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        time.sleep(self.pause)
        try:
            with client.stream(method, f"{self.base_url}{path}", **kwargs) as response:
                if response.status_code == 404:
                    raise ConfigError("Notion could not find the requested content", code="notion_not_found")
                if response.status_code == 400:
                    raise ConfigError("Notion rejected the request", code="notion_bad_request")
                map_http_status(response)
                data = bytearray()
                for chunk in response.iter_bytes():
                    data.extend(chunk)
                    if len(data) > MAX_RESPONSE_BYTES:
                        raise ConfigError("Notion returned an unexpectedly large response", code="response_too_large")
        except httpx.TransportError as err:
            raise TransientError(f"Could not reach Notion ({type(err).__name__})", code="notion_unreachable") from err
        try:
            parsed = json.loads(data)
        except ValueError as err:
            raise TransientError("Notion returned an unreadable response", code="notion_bad_response") from err
        if not isinstance(parsed, dict):
            raise TransientError("Notion returned an unexpected response", code="notion_bad_response")
        return parsed
