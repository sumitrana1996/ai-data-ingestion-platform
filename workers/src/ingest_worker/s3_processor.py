"""Syncs an S3 (or S3-compatible) bucket prefix into the index.

Per run: list the prefix, skip files whose ETag, size and embedding model are unchanged,
download and index the rest, and remove documents whose objects disappeared. A bad file
counts as failed and the run carries on (the job ends PARTIAL). Problems with the whole
source or provider (bad credentials, missing bucket, throttling) raise job-level errors.

Uploaded files use this same processor: the API stores them in the platform's own bucket
under a per-source prefix, and the source's config points there.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import structlog
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError, EndpointConnectionError
from psycopg_pool import ConnectionPool

from .chunking import chunk_blocks
from .crypto import decrypt_secret
from .embeddings import Embedder, batched
from .errors import AuthError, ConfigError, TransientError
from .extractors import ItemError, extract
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob

log = structlog.get_logger()

EMBED_BATCH = 64
DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024

_AUTH_CODES = {"AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch", "ExpiredToken", "InvalidToken"}
_CONFIG_CODES = {"NoSuchBucket", "InvalidBucketName", "PermanentRedirect", "AuthorizationHeaderMalformed"}
_THROTTLE_CODES = {"SlowDown", "Throttling", "ThrottlingException", "RequestLimitExceeded", "RequestTimeout"}


@dataclass(frozen=True)
class S3Config:
    bucket: str
    prefix: str
    region: str
    endpoint: str | None

    @classmethod
    def parse(cls, raw: dict[str, Any]) -> S3Config:
        bucket = raw.get("bucket")
        if not isinstance(bucket, str) or not bucket:
            raise ConfigError("Source has no bucket configured", code="bucket_missing")
        return cls(bucket, str(raw.get("prefix") or ""), str(raw.get("region") or "us-east-1"), raw.get("endpoint"))


def map_client_error(err: Exception) -> Exception:
    """Maps a boto3 failure to the error class the job queue knows how to handle."""
    if isinstance(err, EndpointConnectionError | BotoCoreError):
        return TransientError(f"Could not reach S3 ({type(err).__name__})", code="s3_unreachable")
    if isinstance(err, ClientError):
        code = str(err.response.get("Error", {}).get("Code", ""))
        status = int(err.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0))
        if code in _AUTH_CODES or status == 403:
            return AuthError("S3 denied access: check the credentials and bucket policy", code="s3_access_denied")
        if code in _CONFIG_CODES or code == "404" or status == 404:
            return ConfigError("S3 bucket or prefix was not found", code="s3_bucket_not_found")
        if code in _THROTTLE_CODES or status == 429 or status >= 500:
            retry_after = err.response.get("ResponseMetadata", {}).get("HTTPHeaders", {}).get("retry-after")
            return TransientError(
                f"S3 is unavailable or throttling ({code or status})",
                code="s3_unavailable",
                retry_after=float(retry_after) if retry_after else None,
            )
    return err


class S3Processor:
    #: Bump when behaviour changes in a way that affects how saved configuration is interpreted.
    connector_version = "1.0.0"

    def __init__(
        self,
        pool: ConnectionPool[Any],
        embedder: Embedder,
        *,
        encryption_key: str = "",
        max_file_bytes: int = DEFAULT_MAX_FILE_BYTES,
        client_factory: Callable[..., Any] | None = None,
    ) -> None:
        self.pool = pool
        self.embedder = embedder
        self.encryption_key = encryption_key
        self.max_file_bytes = max_file_bytes
        self.client_factory = client_factory

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = S3Config.parse(job.source_config)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        client = self._client(job, config)

        with self.pool.connection() as conn:
            indexer = Indexer(conn)
            report("EXTRACTING", counters)
            objects = self._list(client, config)
            counters["discovered"] = len(objects)
            known = indexer.known_versions(scope)
            report("NORMALIZING", counters)

            for obj in objects:
                key = obj["Key"]
                version = {
                    "etag": str(obj.get("ETag", "")).strip('"'),
                    "size": int(obj.get("Size", 0)),
                    "last_modified": obj["LastModified"].isoformat() if obj.get("LastModified") else None,
                    "model_id": self.embedder.model_id,
                }
                previous = known.get(key)
                if previous and all(previous.get(k) == version[k] for k in ("etag", "size", "model_id")):
                    counters["skipped"] += 1
                else:
                    try:
                        chunk_count = self._index_object(client, config, indexer, scope, key, version)
                        counters["indexed"] += 1
                        counters["chunks"] += chunk_count
                    except ItemError as err:
                        counters["failed"] += 1
                        log.warning("item.failed", job_id=job.id, key=key, code=err.code, reason=str(err))
                report("NORMALIZING", counters)  # also notices cancellation between files

            report("INDEXING", counters)
            # The listing completed, so anything searchable but not listed has been deleted at the source.
            for external_id in indexer.active_external_ids(scope) - {o["Key"] for o in objects}:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self._record_progress(conn, job, config, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        config = S3Config.parse(job.source_config)
        client = self._client(job, config)
        try:
            page = client.list_objects_v2(Bucket=config.bucket, Prefix=config.prefix, MaxKeys=1)
        except (ClientError, BotoCoreError) as err:
            raise map_client_error(err) from err
        return {"ok": 1, "has_objects": 1 if page.get("KeyCount", 0) > 0 else 0}

    def _client(self, job: ClaimedJob, config: S3Config) -> Any:
        kwargs: dict[str, Any] = {"region_name": config.region}
        if config.endpoint:
            kwargs["endpoint_url"] = config.endpoint
        if job.credential_id:
            secret = self._credential(job)
            kwargs["aws_access_key_id"] = secret["access_key_id"]
            kwargs["aws_secret_access_key"] = secret["secret_access_key"]
        kwargs["config"] = BotoConfig(
            retries={"max_attempts": 3, "mode": "standard"}, connect_timeout=10, read_timeout=60
        )
        if self.client_factory:
            return self.client_factory(**kwargs)
        import boto3

        return boto3.client("s3", **kwargs)

    def _credential(self, job: ClaimedJob) -> dict[str, str]:
        if not self.encryption_key:
            raise ConfigError("CREDENTIALS_ENCRYPTION_KEY is not set on the worker", code="encryption_key_missing")
        with self.pool.connection() as conn:
            row = conn.execute(
                "SELECT encrypted_secret FROM connector_credentials WHERE id = %s AND organization_id = %s",
                (job.credential_id, job.organization_id),
            ).fetchone()
        if row is None:
            raise AuthError("The source's credentials no longer exist", code="credential_missing")
        try:
            secret = json.loads(decrypt_secret(row[0], self.encryption_key))
            return {"access_key_id": secret["access_key_id"], "secret_access_key": secret["secret_access_key"]}
        except Exception as err:  # wrong key, tampered data or malformed JSON; details could be sensitive
            raise ConfigError("Stored credentials could not be decrypted", code="credential_unreadable") from err

    def _list(self, client: Any, config: S3Config) -> list[dict[str, Any]]:
        objects: list[dict[str, Any]] = []
        try:
            for page in client.get_paginator("list_objects_v2").paginate(Bucket=config.bucket, Prefix=config.prefix):
                objects.extend(o for o in page.get("Contents", []) if not o["Key"].endswith("/"))
        except (ClientError, BotoCoreError) as err:
            raise map_client_error(err) from err
        return objects

    def _index_object(
        self, client: Any, config: S3Config, indexer: Indexer, scope: Scope, key: str, version: dict[str, Any]
    ) -> int:
        if version["size"] > self.max_file_bytes:
            raise ItemError(f"File is larger than {self.max_file_bytes // (1024 * 1024)} MB", code="file_too_large")
        try:
            data = client.get_object(Bucket=config.bucket, Key=key)["Body"].read()
        except (ClientError, BotoCoreError) as err:
            mapped = map_client_error(err)
            if isinstance(mapped, ConfigError):  # this one object vanished between list and get
                raise ItemError("Object disappeared during sync", code="object_missing") from err
            raise mapped from err
        extracted = extract(data, key.rsplit("/", 1)[-1])
        chunks = chunk_blocks(extracted.blocks)
        if not chunks:
            raise ItemError("No text to index", code="no_text")
        vectors: list[list[float]] = []
        for batch in batched([c.text for c in chunks], EMBED_BATCH):
            vectors.extend(self.embedder.embed(batch))
        indexer.index_document(
            scope,
            key,
            title=extracted.title,
            mime_type=extracted.mime_type,
            content_hash=hashlib.sha256(data).hexdigest(),
            source_version=version,
            chunks=chunks,
            vectors=vectors,
            model_id=self.embedder.model_id,
        )
        return len(chunks)

    def _record_progress(self, conn: Any, job: ClaimedJob, config: S3Config, counters: Counters) -> None:
        """Saves the checkpoint and usage after the index is durable. Safe to repeat on a replay."""
        with conn.transaction():
            conn.execute(
                """
                INSERT INTO source_sync_states
                    (id, organization_id, source_id, resource_key, checkpoint, last_success_at, updated_at)
                VALUES (gen_random_uuid(), %s, %s, %s, %s::jsonb, now(), now())
                ON CONFLICT (source_id, resource_key)
                DO UPDATE SET checkpoint = EXCLUDED.checkpoint, last_success_at = now(), updated_at = now()
                """,
                (job.organization_id, job.source_id, config.prefix, json.dumps({"objects": counters["discovered"]})),
            )
            for metric, quantity in (
                ("documents_indexed", counters["indexed"]),
                ("chunks_indexed", counters["chunks"]),
            ):
                if quantity:
                    conn.execute(
                        """
                        INSERT INTO usage_records (id, organization_id, project_id, metric, quantity, idempotency_key)
                        VALUES (gen_random_uuid(), %s, %s, %s, %s, %s) ON CONFLICT (idempotency_key) DO NOTHING
                        """,
                        (job.organization_id, job.project_id, metric, quantity, f"{job.id}:{metric}"),
                    )
