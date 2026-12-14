"""Shared parts of processors that turn rows or records (not files) into documents."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from psycopg_pool import ConnectionPool

from .chunking import Block, chunk_blocks
from .crypto import decrypt_secret
from .embeddings import Embedder, batched
from .errors import AuthError, ConfigError
from .indexer import Indexer, Scope
from .oauth import needs_refresh, refresh_credential
from .processing import Counters
from .queue import ClaimedJob

EMBED_BATCH = 64


def render_record(title: str, fields: list[tuple[str, str | None]]) -> list[Block]:
    """A heading with the title, then one paragraph per non-empty field. Empty when there is no text."""
    blocks = [Block(title, kind="heading", level=1)]
    for name, value in fields:
        if value and value.strip():
            blocks.append(Block(f"{name}: {value.strip()}"))
    return blocks if len(blocks) > 1 else []


class RowSyncBase:
    #: Bump when behaviour changes in a way that affects how saved configuration is interpreted.
    connector_version = "1.0.0"

    def __init__(
        self,
        pool: ConnectionPool[Any],
        embedder: Embedder,
        *,
        encryption_key: str = "",
        allow_private_hosts: bool = False,
    ) -> None:
        self.pool = pool
        self.embedder = embedder
        self.encryption_key = encryption_key
        self.allow_private_hosts = allow_private_hosts

    def index_row(
        self,
        indexer: Indexer,
        scope: Scope,
        known: dict[str, dict[str, Any]],
        counters: Counters,
        external_id: str,
        blocks: list[Block],
        extra_version: dict[str, Any] | None = None,
    ) -> None:
        """Indexes one record unless its rendered text and the embedding model are unchanged.

        `extra_version` is stored with the document's version info (for example a source's own last-edited
        time) so connectors can skip unchanged records before fetching their content.
        """
        text = "\n".join(b.text for b in blocks)
        content_hash = hashlib.sha256(text.encode()).hexdigest()
        version = {"hash": content_hash, "model_id": self.embedder.model_id, **(extra_version or {})}
        previous = known.get(external_id)
        if previous and previous.get("hash") == content_hash and previous.get("model_id") == self.embedder.model_id:
            counters["skipped"] += 1
            return
        chunks = chunk_blocks(blocks)
        vectors: list[list[float]] = []
        for batch in batched([c.text for c in chunks], EMBED_BATCH):
            vectors.extend(self.embedder.embed(batch))
        indexer.index_document(
            scope,
            external_id,
            title=blocks[0].text,
            mime_type="text/plain",
            content_hash=content_hash,
            source_version=version,
            chunks=chunks,
            vectors=vectors,
            model_id=self.embedder.model_id,
        )
        counters["indexed"] += 1
        counters["chunks"] += len(chunks)

    def load_credential(self, job: ClaimedJob, *, required: bool) -> dict[str, Any]:
        if not job.credential_id:
            if required:
                raise AuthError("This source has no credentials", code="credential_missing")
            return {}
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
        except Exception as err:  # wrong key, tampered data or malformed JSON; details could be sensitive
            raise ConfigError("Stored credentials could not be decrypted", code="credential_unreadable") from err
        if not isinstance(secret, dict):
            raise ConfigError("Stored credentials could not be decrypted", code="credential_unreadable")
        if needs_refresh(secret):
            # An OAuth access token that is about to expire: renew it (under a row lock) and save the new secret.
            return refresh_credential(
                self.pool,
                self.encryption_key,
                credential_id=job.credential_id,
                organization_id=job.organization_id,
                source_type=job.source_type,
                allow_private=self.allow_private_hosts,
            )
        return secret

    def record_progress(
        self, conn: Any, job: ClaimedJob, resource_key: str, checkpoint: dict[str, Any], counters: Counters
    ) -> None:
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
                (job.organization_id, job.source_id, resource_key, json.dumps(checkpoint)),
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
