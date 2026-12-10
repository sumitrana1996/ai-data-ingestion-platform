from __future__ import annotations

from typing import Any

import pymysql
import pytest

from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.mysql_processor import MysqlConfig, map_db_error, quote

VALID: dict[str, Any] = {
    "host": "db.example.com",
    "database": "app",
    "table": "articles",
    "id_column": "id",
    "text_columns": ["body"],
}


def test_parse_applies_defaults() -> None:
    cfg = MysqlConfig(VALID)
    assert (cfg.port, cfg.tls, cfg.title_column) == (3306, True, None)


@pytest.mark.parametrize(
    "patch",
    [
        {"host": ""},
        {"port": 0},
        {"port": True},
        {"table": "a`; DROP TABLE x; --"},
        {"table": "a b"},
        {"database": "app.evil"},
        {"id_column": "id,1"},
        {"text_columns": []},
        {"text_columns": ["ok", "bad col"]},
        {"title_column": "t t"},
        {"tls": "disable"},
    ],
)
def test_parse_rejects_unsafe_or_incomplete_config(patch: dict[str, Any]) -> None:
    with pytest.raises(ConfigError):
        MysqlConfig({**VALID, **patch})


def test_tls_can_only_be_relaxed_for_local_development() -> None:
    assert MysqlConfig({**VALID, "tls": "disable"}, allow_insecure=True).tls is False


def test_quote_wraps_validated_names() -> None:
    assert quote("articles") == "`articles`"


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        (1045, AuthError),
        (1044, AuthError),
        (1142, AuthError),
        (1049, ConfigError),
        (1146, ConfigError),
        (1054, ConfigError),
        (2003, TransientError),
        (2013, TransientError),
    ],
)
def test_driver_errors_map_to_job_errors(code: int, expected: type[Exception]) -> None:
    assert isinstance(map_db_error(pymysql.err.OperationalError(code, "x")), expected)


def test_unknown_driver_errors_are_retryable_and_other_errors_pass_through() -> None:
    assert isinstance(map_db_error(pymysql.err.InterfaceError("closed")), TransientError)
    err = ValueError("not a database error")
    assert map_db_error(err) is err
