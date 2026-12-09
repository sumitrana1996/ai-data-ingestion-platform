"""Syncs rows of a customer's Postgres table into the index. Each row becomes one document.

Safety rules, because the database address and table names come from the customer:
- The connection is read-only, has a statement timeout, and requires TLS unless the host is private
  and private hosts are explicitly allowed (local development only).
- The host is resolved once, every address must be public, and we connect to that exact address, so a
  name cannot be re-pointed at an internal service between the check and the connection.
- Schema, table and column names are validated and quoted as identifiers, never spliced as text.
- A table with more rows than the configured limit fails the run instead of being truncated, because a
  truncated listing would look like deletions.

A run reads every row, skips rows whose rendered text and embedding model are unchanged (no embedding
cost), indexes the rest, and removes documents for rows that no longer exist.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import re
import socket
from dataclasses import dataclass
from typing import Any

import psycopg
import structlog
from psycopg import sql
from psycopg_pool import ConnectionPool

from .chunking import Block, chunk_blocks
from .crypto import decrypt_secret
from .embeddings import Embedder, batched
from .errors import AuthError, ConfigError, TransientError
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob

log = structlog.get_logger()

EMBED_BATCH = 64
FETCH_BATCH = 500
DEFAULT_MAX_ROWS = 100_000
STATEMENT_TIMEOUT_MS = 60_000
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]{0,62}$")
_SSL_MODES = {"require", "verify-ca", "verify-full"}


def _ident(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _IDENT.match(value):
        raise ConfigError(f"{field} must be a plain identifier (letters, digits, underscore)", code=f"invalid_{field}")
    return value


@dataclass(frozen=True)
class PostgresConfig:
    host: str
    port: int
    database: str
    schema: str
    table: str
    id_column: str
    text_columns: tuple[str, ...]
    title_column: str | None
    sslmode: str
    max_rows: int

    @classmethod
    def parse(cls, raw: dict[str, Any], *, allow_insecure: bool = False) -> PostgresConfig:
        host = raw.get("host")
        if not isinstance(host, str) or not host.strip():
            raise ConfigError("Source has no host configured", code="host_missing")
        port = raw.get("port", 5432)
        if not isinstance(port, int) or not 1 <= port <= 65535:
            raise ConfigError("Port must be between 1 and 65535", code="invalid_port")
        text_columns = raw.get("text_columns")
        if not isinstance(text_columns, list) or not text_columns:
            raise ConfigError("Choose at least one text column to index", code="text_columns_missing")
        sslmode = str(raw.get("sslmode") or "require")
        if sslmode not in _SSL_MODES and not (allow_insecure and sslmode in {"disable", "prefer"}):
            raise ConfigError("sslmode must be require, verify-ca or verify-full", code="invalid_sslmode")
        title = raw.get("title_column")
        return cls(
            host=host.strip(),
            port=port,
            database=_ident_or_name(raw.get("database"), "database"),
            schema=_ident(raw.get("schema") or "public", "schema"),
            table=_ident(raw.get("table"), "table"),
            id_column=_ident(raw.get("id_column"), "id_column"),
            text_columns=tuple(_ident(c, "text_columns") for c in text_columns),
            title_column=_ident(title, "title_column") if title else None,
            sslmode=sslmode,
            max_rows=int(raw.get("max_rows") or DEFAULT_MAX_ROWS),
        )


def _ident_or_name(value: Any, field: str) -> str:
    """Database names may contain dashes and dots; they go to the driver as a parameter, not into SQL."""
    if not isinstance(value, str) or not value or len(value) > 63 or "\x00" in value:
        raise ConfigError(f"{field} is required", code=f"invalid_{field}")
    return value


def resolve_public_address(host: str, port: int, *, allow_private: bool) -> str:
    """Resolves the host and returns one address that is safe to connect to."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as err:
        raise TransientError(f"Could not resolve database host {host}", code="db_host_unresolvable") from err
    addresses = [str(info[4][0]) for info in infos]
    if not addresses:
        raise TransientError(f"Could not resolve database host {host}", code="db_host_unresolvable")
    if not allow_private:
        for address in addresses:
            ip = ipaddress.ip_address(address.split("%")[0])
            if not ip.is_global:
                raise ConfigError(
                    "Database host resolves to a private or internal address, which is not allowed",
                    code="db_host_not_allowed",
                )
    return addresses[0]


def map_db_error(err: Exception) -> Exception:
    if isinstance(err, psycopg.errors.InvalidPassword | psycopg.errors.InvalidAuthorizationSpecification):
        return AuthError("The database rejected the username or password", code="db_auth_failed")
    if isinstance(err, psycopg.errors.InsufficientPrivilege):
        return AuthError("The database user is not allowed to read this table", code="db_permission_denied")
    if isinstance(
        err, psycopg.errors.UndefinedTable | psycopg.errors.UndefinedColumn | psycopg.errors.InvalidSchemaName
    ):
        return ConfigError("Table or column was not found in the database", code="db_object_not_found")
    if isinstance(err, psycopg.errors.QueryCanceled):
        return TransientError("The database query timed out", code="db_timeout")
    if isinstance(err, psycopg.OperationalError):
        text = str(err).lower()
        if "password authentication failed" in text or "no pg_hba.conf entry" in text:
            return AuthError("The database rejected the username or password", code="db_auth_failed")
        if "does not exist" in text:
            return ConfigError("Database was not found", code="db_not_found")
        return TransientError("Could not connect to the database", code="db_unreachable")
    return err


def render_row(title: str, columns: list[tuple[str, str | None]]) -> list[Block]:
    """A heading with the title, then one paragraph per non-empty text column."""
    blocks = [Block(title, kind="heading", level=1)]
    for name, value in columns:
        if value and value.strip():
            blocks.append(Block(f"{name}: {value.strip()}"))
    return blocks if len(blocks) > 1 else []


class PostgresProcessor:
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

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = PostgresConfig.parse(job.source_config, allow_insecure=self.allow_private_hosts)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        credential = self._credential(job)
        address = resolve_public_address(config.host, config.port, allow_private=self.allow_private_hosts)

        seen: set[str] = set()
        with self.pool.connection() as index_conn:
            indexer = Indexer(index_conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            try:
                with self._connect(config, credential, address) as source:
                    for row_id, title, columns in self._rows(source, config):
                        counters["discovered"] += 1
                        if counters["discovered"] > config.max_rows:
                            raise ConfigError(
                                f"Table has more than {config.max_rows} rows; narrow it with a view",
                                code="row_limit_exceeded",
                            )
                        blocks = render_row(title, columns)
                        if not blocks:
                            counters["skipped"] += 1
                            continue
                        seen.add(row_id)
                        self._index_row(indexer, scope, known, counters, row_id, blocks)
                        if counters["discovered"] % 100 == 0:
                            report("NORMALIZING", counters)  # also notices cancellation
            except psycopg.Error as err:
                raise map_db_error(err) from err

            report("INDEXING", counters)
            # The scan completed, so any indexed row that was not seen has been deleted or emptied.
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self._record_progress(index_conn, job, config, counters)
        return counters

    def _index_row(
        self,
        indexer: Indexer,
        scope: Scope,
        known: dict[str, dict[str, Any]],
        counters: Counters,
        row_id: str,
        blocks: list[Block],
    ) -> None:
        text = "\n".join(b.text for b in blocks)
        content_hash = hashlib.sha256(text.encode()).hexdigest()
        version = {"hash": content_hash, "model_id": self.embedder.model_id}
        previous = known.get(row_id)
        if previous and previous.get("hash") == content_hash and previous.get("model_id") == self.embedder.model_id:
            counters["skipped"] += 1
            return
        chunks = chunk_blocks(blocks)
        vectors: list[list[float]] = []
        for batch in batched([c.text for c in chunks], EMBED_BATCH):
            vectors.extend(self.embedder.embed(batch))
        indexer.index_document(
            scope,
            row_id,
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

    def _connect(self, config: PostgresConfig, credential: dict[str, str], address: str) -> psycopg.Connection[Any]:
        try:
            return psycopg.connect(
                host=config.host,
                hostaddr=address,
                port=config.port,
                dbname=config.database,
                user=credential["username"],
                password=credential["password"],
                sslmode=config.sslmode,
                connect_timeout=10,
                options=f"-c default_transaction_read_only=on -c statement_timeout={STATEMENT_TIMEOUT_MS}",
                application_name="ingest-worker",
            )
        except psycopg.Error as err:
            raise map_db_error(err) from err

    def _rows(self, conn: psycopg.Connection[Any], config: PostgresConfig) -> Any:
        """Streams (id, title, [(column, value)]) with a server-side cursor so memory stays flat."""
        columns = [sql.SQL("{}::text").format(sql.Identifier(c)) for c in config.text_columns]
        title = (
            sql.SQL("{}::text").format(sql.Identifier(config.title_column)) if config.title_column else sql.SQL("NULL")
        )
        query = sql.SQL(
            "SELECT {id}::text, {title}, {cols} FROM {schema}.{table} WHERE {id} IS NOT NULL ORDER BY {id}"
        ).format(
            id=sql.Identifier(config.id_column),
            title=title,
            cols=sql.SQL(", ").join(columns),
            schema=sql.Identifier(config.schema),
            table=sql.Identifier(config.table),
        )
        with conn.cursor(name="ingest_scan") as cur:
            cur.itersize = FETCH_BATCH
            cur.execute(query)
            for row in cur:
                row_id, row_title, *values = row
                label = (row_title or "").strip() or f"{config.table} {row_id}"
                yield row_id, label, list(zip(config.text_columns, values, strict=True))

    def _credential(self, job: ClaimedJob) -> dict[str, str]:
        if not job.credential_id:
            raise AuthError("This source has no database credentials", code="credential_missing")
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
            return {"username": secret["username"], "password": secret["password"]}
        except Exception as err:
            raise ConfigError("Stored credentials could not be decrypted", code="credential_unreadable") from err

    def _record_progress(self, conn: Any, job: ClaimedJob, config: PostgresConfig, counters: Counters) -> None:
        with conn.transaction():
            conn.execute(
                """
                INSERT INTO source_sync_states
                    (id, organization_id, source_id, resource_key, checkpoint, last_success_at, updated_at)
                VALUES (gen_random_uuid(), %s, %s, %s, %s::jsonb, now(), now())
                ON CONFLICT (source_id, resource_key)
                DO UPDATE SET checkpoint = EXCLUDED.checkpoint, last_success_at = now(), updated_at = now()
                """,
                (
                    job.organization_id,
                    job.source_id,
                    f"{config.schema}.{config.table}",
                    json.dumps({"rows": counters["discovered"]}),
                ),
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
