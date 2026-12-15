"""Syncs the files in a Google Drive folder (and its subfolders) into the index, read-only.

The customer creates a Google service account, shares a folder with its email address, and gives us the
service account's email and private key. We sign a short-lived token request ourselves; the token address
inside a customer's key file is never used, only Google's fixed addresses. Google Docs and Slides are
exported as text, Sheets as CSV, and ordinary files (text, Markdown, HTML, PDF, DOCX) are downloaded and
extracted like uploads. Files whose modified time and embedding model are unchanged cost no download and
no embeddings, and files that leave the folder leave the index. Exceeding `max_files` fails the run, so a
partial read never deletes data.
"""

from __future__ import annotations

import base64
import json
import re
import time
from typing import Any

import httpx
import structlog
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from .chunking import Block
from .errors import AuthError, ConfigError
from .extractors import ItemError, extract
from .http_json import read_body, request_json
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .rest_processor import build_client
from .row_sync import RowSyncBase

log = structlog.get_logger()

DRIVE_URL = "https://www.googleapis.com"
TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105
SCOPE = "https://www.googleapis.com/auth/drive.readonly"
FOLDER = "application/vnd.google-apps.folder"
EXPORTS = {
    "application/vnd.google-apps.document": ("text/plain", ".txt"),
    "application/vnd.google-apps.presentation": ("text/plain", ".txt"),
    "application/vnd.google-apps.spreadsheet": ("text/csv", ".csv"),
}
DEFAULT_MAX_FILES = 5_000
MAX_DEPTH = 5
MAX_FILE_BYTES = 20 * 1024 * 1024
_FOLDER_ID = re.compile(r"^[A-Za-z0-9_-]{5,100}$")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+$")


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def sign_assertion(client_email: str, private_key_pem: str, token_url: str, now: int | None = None) -> str:
    """Builds the signed JWT that Google exchanges for an access token (RS256, one hour)."""
    issued = int(time.time()) if now is None else now
    claims = {"iss": client_email, "scope": SCOPE, "aud": token_url, "iat": issued, "exp": issued + 3600}
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    payload = b64url(json.dumps(claims).encode())
    try:
        key = serialization.load_pem_private_key(private_key_pem.encode(), password=None)
    except (ValueError, TypeError) as err:
        raise ConfigError("The service account private key is not valid", code="invalid_private_key") from err
    if not isinstance(key, rsa.RSAPrivateKey):
        raise ConfigError("The service account private key must be an RSA key", code="invalid_private_key")
    signature = key.sign(f"{header}.{payload}".encode(), padding.PKCS1v15(), hashes.SHA256())
    return f"{header}.{payload}.{b64url(signature)}"


def folder_id(raw: Any) -> str:
    if isinstance(raw, str) and raw.strip() == "root":
        return "root"  # Google's alias for the signed-in user's My Drive
    if not isinstance(raw, str) or not _FOLDER_ID.match(raw.strip()):
        raise ConfigError("Source needs a valid Google Drive folder id", code="invalid_folder_id")
    return raw.strip()


class DriveProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def __init__(
        self, *args: Any, api_url: str = DRIVE_URL, token_url: str = TOKEN_URL, pause: float = 0.05, **kwargs: Any
    ) -> None:
        super().__init__(*args, **kwargs)
        self.api_url = api_url
        self.token_url = token_url
        self.pause = pause

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = job.source_config or {}
        root = folder_id(config.get("folder_id"))
        max_files = int(config.get("max_files") or DEFAULT_MAX_FILES)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        secret = self.load_credential(job, required=True)
        seen: set[str] = set()

        with (
            self.pool.connection() as conn,
            build_client(
                allow_private=self.allow_private_hosts, headers={"Accept": "application/json"}, auth=None
            ) as client,
        ):
            token = self._bearer(client, secret)
            headers = {"Authorization": f"Bearer {token}"}
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            for item in self._files(client, headers, root):
                counters["discovered"] += 1
                if counters["discovered"] > max_files:
                    raise ConfigError(f"More than {max_files} files in the folder", code="file_limit_exceeded")
                file_id = str(item["id"])
                seen.add(file_id)
                modified = str(item.get("modifiedTime", ""))
                previous = known.get(file_id)
                if (
                    previous
                    and previous.get("drive_modified") == modified
                    and previous.get("model_id") == self.embedder.model_id
                ):
                    counters["skipped"] += 1
                    continue
                try:
                    blocks = self._read(client, headers, item)
                except ItemError as err:
                    if err.code in ("unsupported_format", "no_text"):
                        counters["skipped"] += 1
                        seen.discard(file_id)
                    else:
                        counters["failed"] += 1
                        log.warning("drive_file_failed", file_id=file_id, code=err.code)
                    continue
                if len(blocks) < 2:
                    counters["skipped"] += 1
                    seen.discard(file_id)
                    continue
                self.index_row(
                    indexer, scope, {}, counters, file_id, blocks, extra_version={"drive_modified": modified}
                )
                report("NORMALIZING", counters)

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(conn, job, "google_drive", {"files": counters["discovered"]}, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        root = folder_id((job.source_config or {}).get("folder_id"))
        secret = self.load_credential(job, required=True)
        with build_client(
            allow_private=self.allow_private_hosts, headers={"Accept": "application/json"}, auth=None
        ) as client:
            headers = {"Authorization": f"Bearer {self._bearer(client, secret)}"}
            meta = self._get(
                client, headers, f"/drive/v3/files/{root}", {"fields": "id,mimeType", "supportsAllDrives": "true"}
            )
            if meta.get("mimeType") != FOLDER:
                raise ConfigError("That id is not a folder", code="not_a_folder")
            first = self._list(client, headers, root, None, page_size=10)
        files = [f for f in first.get("files", []) if isinstance(f, dict)]
        return {"ok": 1, "sample_files": len(files), "has_more": 1 if first.get("nextPageToken") else 0}

    # -- helpers --------------------------------------------------------------------------------------------

    def _bearer(self, client: httpx.Client, secret: dict[str, Any]) -> str:
        """The access token: the user's own (Connect with Google) or one minted for a service account."""
        if secret.get("oauth"):
            token = secret.get("token")
            if not isinstance(token, str) or not token:
                raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
            return token
        email, key = self._service_account(secret)
        return self._token(client, email, key)

    @staticmethod
    def _service_account(secret: dict[str, Any]) -> tuple[str, str]:
        email, key = secret.get("client_email"), secret.get("private_key")
        if not isinstance(email, str) or not _EMAIL.match(email) or not isinstance(key, str) or not key:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
        return email, key

    def _token(self, client: httpx.Client, email: str, key: str) -> str:
        assertion = sign_assertion(email, key, self.token_url)
        try:
            data = request_json(
                client,
                "POST",
                self.token_url,
                "Google",
                data={"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion},
            )
        except ConfigError as err:
            if err.code == "api_request_rejected":
                raise AuthError("Google rejected the service account", code="drive_auth_failed") from err
            raise
        token = data.get("access_token")
        if not isinstance(token, str) or not token:
            raise AuthError("Google did not return an access token", code="drive_auth_failed")
        return token

    def _files(self, client: httpx.Client, headers: dict[str, str], root: str) -> Any:
        visited = {root}
        level = [root]
        for depth in range(MAX_DEPTH + 1):
            children: list[str] = []
            for parent in level:
                page: str | None = None
                while True:
                    data = self._list(client, headers, parent, page)
                    for item in data.get("files", []):
                        if not isinstance(item, dict) or not item.get("id"):
                            continue
                        if item.get("mimeType") == FOLDER:
                            if depth < MAX_DEPTH and item["id"] not in visited:
                                visited.add(item["id"])
                                children.append(str(item["id"]))
                        else:
                            yield item
                    page = data.get("nextPageToken")
                    if not page:
                        break
            level = children
            if not level:
                return

    def _list(
        self, client: httpx.Client, headers: dict[str, str], parent: str, page: str | None, page_size: int = 100
    ) -> dict[str, Any]:
        params = {
            "q": f"'{parent}' in parents and trashed = false",
            "fields": "nextPageToken,files(id,name,mimeType,modifiedTime,size)",
            "pageSize": str(page_size),
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        }
        if page:
            params["pageToken"] = page
        return self._get(client, headers, "/drive/v3/files", params)

    def _read(self, client: httpx.Client, headers: dict[str, str], item: dict[str, Any]) -> list[Block]:
        name = str(item.get("name") or "Untitled")
        mime = str(item.get("mimeType", ""))
        file_id = str(item["id"])
        if mime in EXPORTS:
            export_mime, suffix = EXPORTS[mime]
            data = self._bytes(
                client, headers, f"/drive/v3/files/{file_id}/export", {"mimeType": export_mime}, "export"
            )
            filename = f"{name}{suffix}"
        else:
            if int(item.get("size") or 0) > MAX_FILE_BYTES:
                raise ItemError("File is too large to index", code="file_too_large")
            filename = name
            suffix = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
            if suffix not in {".txt", ".md", ".markdown", ".html", ".htm", ".pdf", ".docx", ".csv", ".log"}:
                raise ItemError("Unsupported file type", code="unsupported_format")
            data = self._bytes(client, headers, f"/drive/v3/files/{file_id}", {"alt": "media"}, "download")
        body = extract(data, filename).blocks
        return [Block(name, kind="heading", level=1), *body]

    def _bytes(
        self, client: httpx.Client, headers: dict[str, str], path: str, params: dict[str, str], what: str
    ) -> bytes:
        time.sleep(self.pause)
        try:
            return read_body(
                client,
                "GET",
                f"{self.api_url}{path}",
                "Google Drive",
                params={**params, "supportsAllDrives": "true"},
                headers=headers,
            )
        except ConfigError as err:
            if err.code in ("api_request_rejected", "google_drive_not_found"):  # e.g. export too large
                raise ItemError(f"Could not {what} the file", code=f"{what}_failed") from err
            raise

    def _get(self, client: httpx.Client, headers: dict[str, str], path: str, params: dict[str, str]) -> dict[str, Any]:
        time.sleep(self.pause)
        return request_json(client, "GET", f"{self.api_url}{path}", "Google Drive", params=params, headers=headers)
