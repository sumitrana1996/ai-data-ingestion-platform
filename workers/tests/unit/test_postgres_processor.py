from __future__ import annotations

import socket
from typing import Any

import psycopg
import pytest

from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.postgres_processor import PostgresConfig, map_db_error, render_row, resolve_public_address

VALID: dict[str, Any] = {
    "host": "db.example.com",
    "database": "app",
    "table": "articles",
    "id_column": "id",
    "text_columns": ["body"],
}


def test_parse_applies_defaults() -> None:
    cfg = PostgresConfig.parse(VALID)
    assert (cfg.port, cfg.schema, cfg.sslmode, cfg.title_column) == (5432, "public", "require", None)


@pytest.mark.parametrize(
    "patch",
    [
        {"host": ""},
        {"port": 0},
        {"port": "5432"},
        {"table": 'a"; DROP TABLE x; --'},
        {"table": "a b"},
        {"schema": "public.evil"},
        {"id_column": "id,1"},
        {"text_columns": []},
        {"text_columns": ["ok", "bad;col"]},
        {"title_column": "t t"},
        {"sslmode": "disable"},
        {"sslmode": "prefer"},
        {"database": ""},
    ],
)
def test_parse_rejects_unsafe_or_incomplete_config(patch: dict[str, Any]) -> None:
    with pytest.raises(ConfigError):
        PostgresConfig.parse({**VALID, **patch})


def test_insecure_ssl_modes_only_when_explicitly_allowed() -> None:
    assert PostgresConfig.parse({**VALID, "sslmode": "disable"}, allow_insecure=True).sslmode == "disable"


def test_render_row_builds_heading_and_paragraphs() -> None:
    blocks = render_row("Refunds", [("body", "30 days"), ("notes", None), ("extra", "   ")])
    assert [(b.kind, b.text) for b in blocks] == [("heading", "Refunds"), ("paragraph", "body: 30 days")]


def test_render_row_with_no_text_is_empty() -> None:
    assert render_row("Title", [("body", None), ("x", "")]) == []


def _fake_resolver(monkeypatch: pytest.MonkeyPatch, addresses: list[str]) -> None:
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 5432)) for ip in addresses],
    )


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.0.0.5",
        "192.168.1.9",
        "172.16.0.1",
        "169.254.169.254",
        "0.0.0.0",  # noqa: S104
        "::1",
        "fd00::1",
        "100.64.0.1",
    ],
)
def test_private_and_internal_addresses_are_refused(monkeypatch: pytest.MonkeyPatch, address: str) -> None:
    _fake_resolver(monkeypatch, [address])
    with pytest.raises(ConfigError) as exc:
        resolve_public_address("db.example.com", 5432, allow_private=False)
    assert exc.value.code == "db_host_not_allowed"


def test_one_private_answer_among_public_ones_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_resolver(monkeypatch, ["93.184.216.34", "10.0.0.1"])
    with pytest.raises(ConfigError):
        resolve_public_address("db.example.com", 5432, allow_private=False)


def test_public_address_is_returned_and_private_allowed_in_dev(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_resolver(monkeypatch, ["93.184.216.34"])
    assert resolve_public_address("x", 5432, allow_private=False) == "93.184.216.34"
    _fake_resolver(monkeypatch, ["127.0.0.1"])
    assert resolve_public_address("x", 5432, allow_private=True) == "127.0.0.1"


def test_unresolvable_host_is_retryable(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*_a: Any, **_k: Any) -> None:
        raise socket.gaierror("nope")

    monkeypatch.setattr(socket, "getaddrinfo", boom)
    with pytest.raises(TransientError):
        resolve_public_address("nope.invalid", 5432, allow_private=False)


def test_db_errors_map_to_job_error_classes() -> None:
    assert isinstance(map_db_error(psycopg.errors.InsufficientPrivilege("x")), AuthError)
    assert isinstance(map_db_error(psycopg.errors.UndefinedTable("x")), ConfigError)
    assert isinstance(map_db_error(psycopg.errors.QueryCanceled("x")), TransientError)
    assert isinstance(map_db_error(psycopg.OperationalError("password authentication failed for user")), AuthError)
    assert isinstance(map_db_error(psycopg.OperationalError("connection refused")), TransientError)
