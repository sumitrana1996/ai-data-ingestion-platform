"""Syncs rows of a customer's MySQL or MariaDB table into the index. Each row becomes one document.

Same safety rules as the Postgres connector, because the address and names come from the customer:
read-only session, timeouts, TLS required (unless private hosts are allowed for local development),
public addresses only with the connection made to the exact address that was checked, validated
identifiers, and a row limit that fails the run instead of truncating it.

Limits of version 1: full pass every run (no watermark mode yet), and TLS without certificate or
hostname verification, because the driver cannot verify a hostname while connecting to a pinned address.
"""

from __future__ import annotations

import re
from typing import Any

import pymysql
import pymysql.cursors
import structlog

from .errors import AuthError, ConfigError, TransientError
from .indexer import Indexer, Scope
from .postgres_processor import DEFAULT_MAX_ROWS, resolve_public_address
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .row_sync import RowSyncBase, render_record

log = structlog.get_logger()

FETCH_BATCH = 500
READ_TIMEOUT_SECONDS = 60
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]{0,63}$")


def _ident(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _IDENT.match(value):
        raise ConfigError(f"{field} must be a plain identifier (letters, digits, underscore)", code=f"invalid_{field}")
    return value


def quote(name: str) -> str:
    """Backtick-quotes an identifier that has already passed validation (so it cannot contain a backtick)."""
    return f"`{name}`"


class MysqlConfig:
    def __init__(self, raw: dict[str, Any], *, allow_insecure: bool = False) -> None:
        host = raw.get("host")
        if not isinstance(host, str) or not host.strip():
            raise ConfigError("Source has no host configured", code="host_missing")
        port = raw.get("port", 3306)
        if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
            raise ConfigError("Port must be between 1 and 65535", code="invalid_port")
        text_columns = raw.get("text_columns")
        if not isinstance(text_columns, list) or not text_columns:
            raise ConfigError("Choose at least one text column to index", code="text_columns_missing")
        if raw.get("tls", "require") != "require" and not allow_insecure:
            raise ConfigError("TLS is required for MySQL sources", code="invalid_tls")
        title = raw.get("title_column")
        self.host = host.strip()
        self.port = port
        self.database = _ident(raw.get("database"), "database")
        self.table = _ident(raw.get("table"), "table")
        self.id_column = _ident(raw.get("id_column"), "id_column")
        self.text_columns = tuple(_ident(c, "text_columns") for c in text_columns)
        self.title_column = _ident(title, "title_column") if title else None
        self.tls = raw.get("tls", "require") == "require"
        self.max_rows = int(raw.get("max_rows") or DEFAULT_MAX_ROWS)


def map_db_error(err: Exception) -> Exception:
    if isinstance(err, pymysql.err.OperationalError | pymysql.err.ProgrammingError):
        code = err.args[0] if err.args and isinstance(err.args[0], int) else 0
        if code in (1044, 1045, 1142, 1143, 1227):
            return AuthError("The database rejected the user or its permissions", code="db_auth_failed")
        if code in (1049, 1146, 1054, 1051):
            return ConfigError("Database, table or column was not found", code="db_object_not_found")
        if code in (2003, 2002, 2006, 2013, 1040, 1205, 3024, 1317):
            return TransientError("Could not connect to or query the database", code="db_unreachable")
    if isinstance(err, pymysql.err.Error):
        return TransientError("Could not read from the database", code="db_unreachable")
    return err


class MysqlProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        config = MysqlConfig(job.source_config, allow_insecure=self.allow_private_hosts)
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        credential = self._db_credential(job)
        address = resolve_public_address(config.host, config.port, allow_private=self.allow_private_hosts)
        seen: set[str] = set()

        with self.pool.connection() as index_conn:
            indexer = Indexer(index_conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            conn = self._connect(config, credential, address)
            try:
                with conn.cursor(pymysql.cursors.SSCursor) as cur:
                    cur.execute(self._select(config))
                    while batch := cur.fetchmany(FETCH_BATCH):
                        for row_id, title, *values in batch:
                            counters["discovered"] += 1
                            if counters["discovered"] > config.max_rows:
                                raise ConfigError(
                                    f"Table has more than {config.max_rows} rows; narrow it with a view",
                                    code="row_limit_exceeded",
                                )
                            fields = [
                                (c, None if v is None else str(v))
                                for c, v in zip(config.text_columns, values, strict=True)
                            ]
                            blocks = render_record((title or "").strip() or f"{config.table} {row_id}", fields)
                            if not blocks:
                                counters["skipped"] += 1
                                continue
                            seen.add(str(row_id))
                            self.index_row(indexer, scope, known, counters, str(row_id), blocks)
                        report("NORMALIZING", counters)  # also notices cancellation between batches
            except pymysql.err.Error as err:
                raise map_db_error(err) from err
            finally:
                conn.close()

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(
                index_conn, job, f"{config.database}.{config.table}", {"rows": counters["discovered"]}, counters
            )
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        config = MysqlConfig(job.source_config, allow_insecure=self.allow_private_hosts)
        credential = self._db_credential(job)
        address = resolve_public_address(config.host, config.port, allow_private=self.allow_private_hosts)
        conn = self._connect(config, credential, address)
        try:
            with conn.cursor() as cur:
                columns = [
                    config.id_column,
                    *config.text_columns,
                    *([config.title_column] if config.title_column else []),
                ]
                cur.execute(f"SELECT {', '.join(quote(c) for c in columns)} FROM {quote(config.table)} LIMIT 5")  # noqa: S608
                sample = cur.fetchall()
                cur.execute(
                    "SELECT table_rows FROM information_schema.tables WHERE table_schema = %s AND table_name = %s",
                    (config.database, config.table),
                )
                row = cur.fetchone()
        except pymysql.err.Error as err:
            raise map_db_error(err) from err
        finally:
            conn.close()
        estimated = int(row[0] or 0) if row else 0
        return {
            "ok": 1,
            "sample_rows": len(sample),
            "estimated_rows": estimated,
            "over_row_limit": 1 if estimated > config.max_rows else 0,
        }

    @staticmethod
    def _select(config: MysqlConfig) -> str:
        title = f"CAST({quote(config.title_column)} AS CHAR)" if config.title_column else "NULL"
        cols = ", ".join(f"CAST({quote(c)} AS CHAR)" for c in config.text_columns)
        return (  # identifiers were validated and are quoted
            f"SELECT CAST({quote(config.id_column)} AS CHAR), {title}, {cols} "  # noqa: S608
            f"FROM {quote(config.table)} WHERE {quote(config.id_column)} IS NOT NULL ORDER BY {quote(config.id_column)}"
        )

    def _connect(self, config: MysqlConfig, credential: dict[str, str], address: str) -> pymysql.Connection[Any]:
        try:
            conn = pymysql.connect(
                host=address,
                port=config.port,
                user=credential["username"],
                password=credential["password"],
                database=config.database,
                connect_timeout=10,
                read_timeout=READ_TIMEOUT_SECONDS,
                write_timeout=READ_TIMEOUT_SECONDS,
                ssl={"check_hostname": False} if config.tls else None,
                ssl_verify_cert=False,
                ssl_verify_identity=False,
                autocommit=True,
                client_flag=0,
            )
            with conn.cursor() as cur:
                cur.execute("SET SESSION TRANSACTION READ ONLY")
            return conn
        except pymysql.err.Error as err:
            raise map_db_error(err) from err

    def _db_credential(self, job: ClaimedJob) -> dict[str, str]:
        secret = self.load_credential(job, required=True)
        try:
            return {"username": secret["username"], "password": secret["password"]}
        except KeyError as err:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable") from err
