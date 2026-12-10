"""Syncs records from a customer's JSON REST API into the index. Each record becomes one document.

The API address is chosen by the customer, so every request is treated as hostile territory:
- HTTPS only (plain HTTP only when private hosts are allowed for local development).
- Name resolution and the public-address check happen inside the socket connect, on the exact address
  we then connect to, so a name cannot be re-pointed at an internal service between check and use.
- Redirects are refused, because a redirect could send us to an address we never checked.
- Responses are size-capped, requests time out, and page and record counts are limited. Exceeding the
  record limit fails the run rather than truncating, since a truncated listing would look like deletions.
"""

from __future__ import annotations

import ipaddress
import json
import re
import socket
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpcore
import httpx
import structlog

from .errors import AuthError, ConfigError, TransientError
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .row_sync import RowSyncBase, render_record

log = structlog.get_logger()

DEFAULT_MAX_ITEMS = 100_000
DEFAULT_MAX_PAGES = 200
MAX_RESPONSE_BYTES = 10 * 1024 * 1024
REQUEST_TIMEOUT = httpx.Timeout(30.0, connect=10.0)
_TOKEN = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$")
_FIELD = re.compile(r"^[A-Za-z0-9_.\-\[\]$]{1,200}$")
_FORBIDDEN_HEADERS = {"host", "content-length", "transfer-encoding", "connection"}


def _field(value: Any, name: str) -> str:
    if not isinstance(value, str) or not _FIELD.match(value):
        raise ConfigError(f"{name} must be a field name or dotted path", code=f"invalid_{name}")
    return value


@dataclass(frozen=True)
class Pagination:
    kind: str  # "none", "page" or "cursor"
    page_param: str = "page"
    start: int = 1
    size_param: str | None = None
    size: int | None = None
    cursor_param: str = "cursor"
    next_cursor_path: str = ""


@dataclass(frozen=True)
class RestConfig:
    url: str
    items_path: str
    id_field: str
    text_fields: tuple[str, ...]
    title_field: str | None
    params: dict[str, str]
    pagination: Pagination
    max_items: int
    max_pages: int

    @classmethod
    def parse(cls, raw: dict[str, Any], *, allow_insecure: bool = False) -> RestConfig:
        url = raw.get("url")
        parts = urlsplit(url) if isinstance(url, str) else None
        if not parts or not parts.hostname or parts.scheme not in ("https", "http"):
            raise ConfigError("Source needs a valid https URL", code="invalid_url")
        if parts.scheme == "http" and not allow_insecure:
            raise ConfigError("The API URL must use https", code="insecure_url")
        if parts.username or parts.password:
            raise ConfigError("Put credentials in the credential, not in the URL", code="credentials_in_url")
        text_fields = raw.get("text_fields")
        if not isinstance(text_fields, list) or not text_fields:
            raise ConfigError("Choose at least one text field to index", code="text_fields_missing")
        params = raw.get("params") or {}
        if (
            not isinstance(params, dict)
            or len(params) > 20
            or not all(isinstance(k, str) and isinstance(v, str) for k, v in params.items())
        ):
            raise ConfigError("params must be up to 20 text values", code="invalid_params")
        title = raw.get("title_field")
        return cls(
            url=url if isinstance(url, str) else "",
            items_path=str(raw.get("items_path") or ""),
            id_field=_field(raw.get("id_field"), "id_field"),
            text_fields=tuple(_field(f, "text_fields") for f in text_fields),
            title_field=_field(title, "title_field") if title else None,
            params=params,
            pagination=_parse_pagination(raw.get("pagination") or {"type": "none"}),
            max_items=int(raw.get("max_items") or DEFAULT_MAX_ITEMS),
            max_pages=int(raw.get("max_pages") or DEFAULT_MAX_PAGES),
        )


def _parse_pagination(raw: Any) -> Pagination:
    kind = raw.get("type") if isinstance(raw, dict) else None
    if kind == "none":
        return Pagination("none")
    if kind == "page":
        size = raw.get("size")
        return Pagination(
            "page",
            page_param=_token(raw.get("page_param", "page")),
            start=int(raw.get("start", 1)),
            size_param=_token(raw["size_param"]) if raw.get("size_param") else None,
            size=int(size) if size else None,
        )
    if kind == "cursor":
        return Pagination(
            "cursor",
            cursor_param=_token(raw.get("cursor_param", "cursor")),
            next_cursor_path=_field(raw.get("next_cursor_path"), "next_cursor_path"),
        )
    raise ConfigError("pagination.type must be none, page or cursor", code="invalid_pagination")


def _token(value: Any) -> str:
    if not isinstance(value, str) or not _TOKEN.match(value):
        raise ConfigError("Invalid pagination parameter name", code="invalid_pagination")
    return value


def get_path(obj: Any, path: str) -> Any:
    """Reads a dotted path such as "data.items" or "tags.0.name". Returns None when any step is missing."""
    cur = obj
    for step in [s for s in path.split(".") if s]:
        if isinstance(cur, dict):
            cur = cur.get(step)
        elif isinstance(cur, list) and step.isdigit() and int(step) < len(cur):
            cur = cur[int(step)]
        else:
            return None
    return cur


def to_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, bool | int | float):
        return str(value)
    if isinstance(value, list) and all(isinstance(v, str | int | float) and not isinstance(v, bool) for v in value):
        return ", ".join(str(v) for v in value)
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def check_public(address: str, *, allow_private: bool) -> None:
    if allow_private:
        return
    if not ipaddress.ip_address(address.split("%")[0]).is_global:
        raise ConfigError(
            "API host resolves to a private or internal address, which is not allowed", code="host_not_allowed"
        )


class PinnedBackend(httpcore.SyncBackend):
    """Resolves the host, refuses non-public addresses, and connects to the address it checked."""

    def __init__(self, *, allow_private: bool) -> None:
        super().__init__()
        self.allow_private = allow_private

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Any = None,
    ) -> Any:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except socket.gaierror as err:
            raise TransientError(f"Could not resolve {host}", code="host_unresolvable") from err
        addresses = [str(i[4][0]) for i in infos]
        for address in addresses:
            check_public(address, allow_private=self.allow_private)
        return super().connect_tcp(addresses[0], port, timeout, local_address, socket_options)


def build_client(*, allow_private: bool, headers: dict[str, str], auth: httpx.Auth | None) -> httpx.Client:
    transport = httpx.HTTPTransport(retries=0)
    transport._pool._network_backend = PinnedBackend(allow_private=allow_private)
    return httpx.Client(
        transport=transport, timeout=REQUEST_TIMEOUT, follow_redirects=False, headers=headers, auth=auth
    )


def auth_from_credential(secret: dict[str, Any]) -> tuple[dict[str, str], httpx.Auth | None]:
    if not secret:
        return {}, None
    kind = secret.get("type")
    try:
        if kind == "bearer":
            return {"Authorization": f"Bearer {secret['token']}"}, None
        if kind == "header":
            name = str(secret["name"])
            if not _TOKEN.match(name) or name.lower() in _FORBIDDEN_HEADERS:
                raise ConfigError("Credential header name is not allowed", code="invalid_credential")
            return {name: str(secret["value"])}, None
        if kind == "basic":
            return {}, httpx.BasicAuth(str(secret["username"]), str(secret["password"]))
    except KeyError as err:
        raise ConfigError("Stored credentials are incomplete", code="credential_unreadable") from err
    raise ConfigError("Unknown credential type", code="invalid_credential")


def map_http_status(response: httpx.Response) -> None:
    status = response.status_code
    if 300 <= status < 400:
        raise ConfigError("The API redirected the request; use its final URL", code="redirect_not_allowed")
    if status in (401, 403):
        raise AuthError(f"The API rejected the credentials ({status})", code="api_auth_failed")
    if status == 429 or status >= 500:
        retry_after = response.headers.get("retry-after", "")
        raise TransientError(
            f"The API is unavailable or rate limiting ({status})",
            code="api_unavailable",
            retry_after=float(retry_after) if retry_after.isdigit() else None,
        )
    if status >= 400:
        raise ConfigError(f"The API returned {status}", code="api_request_rejected")


class RestProcessor(RowSyncBase):
    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = RestConfig.parse(job.source_config, allow_insecure=self.allow_private_hosts)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        headers, auth = auth_from_credential(self.load_credential(job, required=False))
        seen: set[str] = set()

        with (
            self.pool.connection() as conn,
            build_client(allow_private=self.allow_private_hosts, headers=headers, auth=auth) as client,
        ):
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            for items in self._pages(client, config):
                for item in items:
                    counters["discovered"] += 1
                    if counters["discovered"] > config.max_items:
                        raise ConfigError(
                            f"The API returned more than {config.max_items} records", code="record_limit_exceeded"
                        )
                    record_id = get_path(item, config.id_field) if isinstance(item, dict) else None
                    if not isinstance(record_id, str | int) or isinstance(record_id, bool) or str(record_id) == "":
                        counters["failed"] += 1
                        log.warning("item.failed", job_id=job.id, code="missing_id")
                        continue
                    external_id = str(record_id)
                    if external_id in seen:
                        counters["failed"] += 1
                        log.warning("item.failed", job_id=job.id, code="duplicate_id")
                        continue
                    title = (to_text(get_path(item, config.title_field)) if config.title_field else None) or ""
                    blocks = render_record(
                        title.strip() or f"Record {external_id}",
                        [(f, to_text(get_path(item, f))) for f in config.text_fields],
                    )
                    if not blocks:
                        counters["skipped"] += 1
                        continue
                    seen.add(external_id)
                    self.index_row(indexer, scope, known, counters, external_id, blocks)
                report("NORMALIZING", counters)  # also notices cancellation between pages

            report("INDEXING", counters)
            # Every page was read, so anything searchable that was not returned has been removed at the source.
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            host = urlsplit(config.url).hostname or "api"
            self.record_progress(
                conn, job, f"rest:{host}{urlsplit(config.url).path}", {"records": counters["discovered"]}, counters
            )
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        config = RestConfig.parse(job.source_config, allow_insecure=self.allow_private_hosts)
        headers, auth = auth_from_credential(self.load_credential(job, required=False))
        with build_client(allow_private=self.allow_private_hosts, headers=headers, auth=auth) as client:
            items: list[Any] = next(iter(self._pages(client, config)), [])
        sample = [i for i in items[:20] if isinstance(i, dict)]
        with_id = [i for i in sample if get_path(i, config.id_field) not in (None, "")]
        with_text = [i for i in sample if any(to_text(get_path(i, f)) for f in config.text_fields)]
        if sample and not with_id:
            raise ConfigError(f"None of the first records has the field {config.id_field}", code="id_field_not_found")
        if sample and not with_text:
            raise ConfigError("None of the first records has any of the text fields", code="text_fields_not_found")
        return {
            "ok": 1,
            "sample_records": len(sample),
            "records_with_id": len(with_id),
            "records_with_text": len(with_text),
        }

    def _pages(self, client: httpx.Client, config: RestConfig) -> Any:
        page = config.pagination
        cursor: str | None = None
        number = page.start
        for _ in range(config.max_pages):
            params = dict(config.params)
            if page.kind == "page":
                params[page.page_param] = str(number)
                if page.size_param and page.size:
                    params[page.size_param] = str(page.size)
            elif page.kind == "cursor" and cursor:
                params[page.cursor_param] = cursor
            body = self._fetch(client, config.url, params)
            items = get_path(body, config.items_path) if config.items_path else body
            if not isinstance(items, list):
                raise ConfigError("items_path does not point at a list in the response", code="items_not_found")
            yield items
            if page.kind == "none":
                return
            if page.kind == "page":
                if not items or (page.size and len(items) < page.size):
                    return
                number += 1
            else:
                nxt = get_path(body, page.next_cursor_path)
                if nxt in (None, ""):
                    return
                cursor = str(nxt)
        raise ConfigError(f"The API has more than {config.max_pages} pages", code="page_limit_exceeded")

    def _fetch(self, client: httpx.Client, url: str, params: dict[str, str]) -> Any:
        try:
            with client.stream("GET", url, params=params, headers={"Accept": "application/json"}) as response:
                map_http_status(response)
                data = bytearray()
                for chunk in response.iter_bytes():
                    data.extend(chunk)
                    if len(data) > MAX_RESPONSE_BYTES:
                        raise ConfigError("The API response is larger than 10 MB", code="response_too_large")
        except httpx.TransportError as err:
            raise TransientError(f"Could not reach the API ({type(err).__name__})", code="api_unreachable") from err
        try:
            return json.loads(data)
        except ValueError as err:
            raise ConfigError("The API did not return JSON", code="invalid_json") from err
