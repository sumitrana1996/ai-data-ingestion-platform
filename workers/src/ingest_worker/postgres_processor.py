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

import ipaddress
import re
import socket
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg
import structlog
from psycopg import sql

from .errors import AuthError, ConfigError, TransientError
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .row_sync import RowSyncBase, render_record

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
    watermark_column: str | None = None
    full_refresh_hours: int = 24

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
        watermark = raw.get("watermark_column")
        sync_mode = raw.get("sync_mode") or ("incremental" if watermark else "full")
        if sync_mode not in ("full", "incremental"):
            raise ConfigError("sync_mode must be full or incremental", code="invalid_sync_mode")
        if sync_mode == "incremental" and not watermark:
            raise ConfigError("Incremental sync needs a watermark column", code="watermark_column_missing")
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
            watermark_column=_ident(watermark, "watermark_column") if sync_mode == "incremental" else None,
            full_refresh_hours=int(raw.get("full_refresh_hours") or 24),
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


render_row = render_record


class PostgresProcessor(RowSyncBase):
    # 1.1.0: added incremental sync. Saved 1.0.0 configurations behave exactly as before (full sync).
    connector_version = "1.1.0"

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = PostgresConfig.parse(job.source_config, allow_insecure=self.allow_private_hosts)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        credential = self._db_credential(job)
        address = resolve_public_address(config.host, config.port, allow_private=self.allow_private_hosts)

        seen: set[str] = set()
        resource_key = f"{config.schema}.{config.table}"
        with self.pool.connection() as index_conn:
            indexer = Indexer(index_conn)
            known = indexer.known_versions(scope)
            since, last_full_at = self._plan(index_conn, job, config, resource_key)
            full = since is None  # a full pass reads every row, so it is the only pass that can detect deletions
            watermark = since
            report("EXTRACTING", counters)
            try:
                with self._connect(config, credential, address) as source:
                    if full and config.watermark_column:
                        # Read before scanning: rows changed during the scan are then re-read next time, never missed.
                        watermark = self._max_watermark(source, config)
                    for row_id, title, columns, row_watermark in self._rows(source, config, since):
                        if row_watermark is not None:
                            watermark = row_watermark if since is not None else watermark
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
                        self.index_row(indexer, scope, known, counters, row_id, blocks)
                        if counters["discovered"] % 100 == 0:
                            report("NORMALIZING", counters)  # also notices cancellation
            except psycopg.Error as err:
                raise map_db_error(err) from err

            report("INDEXING", counters)
            if full:
                # The whole table was read, so any indexed row that was not seen has been deleted or emptied.
                for external_id in indexer.active_external_ids(scope) - seen:
                    if indexer.delete_document(scope, external_id):
                        counters["deleted"] += 1
            counters["incremental"] = 0 if full else 1
            checkpoint: dict[str, Any] = {"rows": counters["discovered"], "mode": "full" if full else "incremental"}
            if config.watermark_column:
                checkpoint["watermark"] = watermark
                checkpoint["last_full_at"] = datetime.now(UTC).isoformat() if full else last_full_at
            self.record_progress(index_conn, job, resource_key, checkpoint, counters)
        return counters

    def _plan(
        self, conn: Any, job: ClaimedJob, config: PostgresConfig, resource_key: str
    ) -> tuple[str | None, str | None]:
        """Returns (watermark to read from, time of the last full pass). A watermark of None means a full pass."""
        if not config.watermark_column:
            return None, None
        row = conn.execute(
            "SELECT checkpoint FROM source_sync_states WHERE source_id = %s AND resource_key = %s",
            (job.source_id, resource_key),
        ).fetchone()
        checkpoint = row[0] if row and isinstance(row[0], dict) else {}
        watermark, last_full = checkpoint.get("watermark"), checkpoint.get("last_full_at")
        if not isinstance(watermark, str) or not isinstance(last_full, str):
            return None, None
        try:
            age = datetime.now(UTC) - datetime.fromisoformat(last_full)
        except ValueError:
            return None, None
        if age.total_seconds() > config.full_refresh_hours * 3600:
            return None, last_full  # time for a full pass, which also catches deletions
        return watermark, last_full

    @staticmethod
    def _max_watermark(conn: psycopg.Connection[Any], config: PostgresConfig) -> str | None:
        row = conn.execute(
            sql.SQL("SELECT max({wm})::text FROM {schema}.{table}").format(
                wm=sql.Identifier(config.watermark_column or ""),
                schema=sql.Identifier(config.schema),
                table=sql.Identifier(config.table),
            )
        ).fetchone()
        return str(row[0]) if row and row[0] is not None else None

    def test(self, job: ClaimedJob) -> Counters:
        config = PostgresConfig.parse(job.source_config, allow_insecure=self.allow_private_hosts)
        credential = self._db_credential(job)
        address = resolve_public_address(config.host, config.port, allow_private=self.allow_private_hosts)
        try:
            with self._connect(config, credential, address) as conn:
                # Selecting every configured column proves the table, columns and read permission all work.
                sample = conn.execute(self._sample_query(config)).fetchall()
                estimate = conn.execute(
                    "SELECT c.reltuples::bigint FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace"
                    " WHERE n.nspname = %s AND c.relname = %s",
                    (config.schema, config.table),
                ).fetchone()
        except psycopg.Error as err:
            raise map_db_error(err) from err
        estimated = max(0, int(estimate[0])) if estimate else 0
        return {
            "ok": 1,
            "sample_rows": len(sample),
            "estimated_rows": estimated,
            "over_row_limit": 1 if estimated > config.max_rows else 0,
        }

    @staticmethod
    def _sample_query(config: PostgresConfig) -> sql.Composed:
        columns = [
            config.id_column,
            *config.text_columns,
            *([config.title_column] if config.title_column else []),
            *([config.watermark_column] if config.watermark_column else []),
        ]
        return sql.SQL("SELECT {cols} FROM {schema}.{table} LIMIT 5").format(
            cols=sql.SQL(", ").join(sql.Identifier(c) for c in columns),
            schema=sql.Identifier(config.schema),
            table=sql.Identifier(config.table),
        )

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

    def _rows(self, conn: psycopg.Connection[Any], config: PostgresConfig, since: str | None = None) -> Any:
        """Streams (id, title, [(column, value)], watermark) with a server-side cursor so memory stays flat.

        With `since`, only rows at or after that watermark are read, oldest first. The boundary rows are read again
        on purpose (>=), so a row written with the same timestamp after the last run is never missed; rows that
        did not change are skipped by their content hash without re-embedding.
        """
        columns = [sql.SQL("{}::text").format(sql.Identifier(c)) for c in config.text_columns]
        title = (
            sql.SQL("{}::text").format(sql.Identifier(config.title_column)) if config.title_column else sql.SQL("NULL")
        )
        wm = sql.Identifier(config.watermark_column) if config.watermark_column else None
        query = sql.SQL(
            "SELECT {id}::text, {title}, {wm_select}, {cols} FROM {schema}.{table} WHERE {id} IS NOT NULL{wm_where}"
            " ORDER BY {order}"
        ).format(
            id=sql.Identifier(config.id_column),
            title=title,
            wm_select=sql.SQL("{}::text").format(wm) if wm else sql.SQL("NULL"),
            cols=sql.SQL(", ").join(columns),
            schema=sql.Identifier(config.schema),
            table=sql.Identifier(config.table),
            wm_where=sql.SQL(" AND {} >= %s").format(wm) if wm and since is not None else sql.SQL(""),
            order=wm if wm and since is not None else sql.Identifier(config.id_column),
        )
        with conn.cursor(name="ingest_scan") as cur:
            cur.itersize = FETCH_BATCH
            cur.execute(query, (since,) if wm and since is not None else None)
            for row in cur:
                row_id, row_title, row_watermark, *values = row
                label = (row_title or "").strip() or f"{config.table} {row_id}"
                yield row_id, label, list(zip(config.text_columns, values, strict=True)), row_watermark

    def _db_credential(self, job: ClaimedJob) -> dict[str, str]:
        secret = self.load_credential(job, required=True)
        try:
            return {"username": secret["username"], "password": secret["password"]}
        except KeyError as err:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable") from err
