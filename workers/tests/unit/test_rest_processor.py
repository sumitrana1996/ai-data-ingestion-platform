from __future__ import annotations

import socket
from typing import Any

import httpx
import pytest

from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.rest_processor import (
    PinnedBackend,
    RestConfig,
    auth_from_credential,
    get_path,
    map_http_status,
    to_text,
)

VALID: dict[str, Any] = {"url": "https://api.example.com/v1/articles", "id_field": "id", "text_fields": ["body"]}


def test_parse_defaults() -> None:
    cfg = RestConfig.parse(VALID)
    assert (cfg.items_path, cfg.pagination.kind, cfg.title_field, cfg.max_pages) == ("", "none", None, 200)


@pytest.mark.parametrize(
    "patch",
    [
        {"url": ""},
        {"url": "ftp://x.com/a"},
        {"url": "http://api.example.com/a"},
        {"url": "https://user:pass@api.example.com/a"},
        {"url": None},
        {"id_field": "id; drop"},
        {"id_field": None},
        {"text_fields": []},
        {"text_fields": ["ok", "bad field"]},
        {"title_field": "a b"},
        {"params": {"a": 1}},
        {"params": {str(i): "x" for i in range(21)}},
        {"pagination": {"type": "weird"}},
        {"pagination": {"type": "cursor"}},
        {"pagination": {"type": "page", "page_param": "bad param"}},
    ],
)
def test_parse_rejects_unsafe_or_incomplete_config(patch: dict[str, Any]) -> None:
    with pytest.raises(ConfigError):
        RestConfig.parse({**VALID, **patch})


def test_http_is_allowed_only_for_local_development() -> None:
    assert RestConfig.parse({**VALID, "url": "http://localhost:9/a"}, allow_insecure=True).url.startswith("http://")


def test_get_path_walks_dicts_and_lists() -> None:
    data = {"data": {"items": [{"name": "a"}, {"name": "b"}]}}
    assert get_path(data, "data.items.1.name") == "b"
    assert get_path(data, "data.missing.x") is None
    assert get_path(data, "data.items.9") is None
    assert get_path(data, "") == data


def test_to_text_flattens_values() -> None:
    assert to_text(None) is None
    assert to_text("x") == "x"
    assert to_text(3) == "3"
    assert to_text(True) == "True"
    assert to_text(["a", 2]) == "a, 2"
    assert to_text({"b": 1, "a": 2}) == '{"a": 2, "b": 1}'
    assert to_text([{"a": 1}]) == '[{"a": 1}]'


def test_auth_from_credential() -> None:
    assert auth_from_credential({}) == ({}, None)
    assert auth_from_credential({"type": "bearer", "token": "t"})[0] == {"Authorization": "Bearer t"}
    assert auth_from_credential({"type": "header", "name": "X-Api-Key", "value": "v"})[0] == {"X-Api-Key": "v"}
    assert isinstance(auth_from_credential({"type": "basic", "username": "u", "password": "p"})[1], httpx.BasicAuth)


@pytest.mark.parametrize(
    "secret",
    [
        {"type": "bearer"},
        {"type": "nope"},
        {"type": "header", "name": "Host", "value": "x"},
        {"type": "header", "name": "a b", "value": "x"},
    ],
)
def test_bad_credentials_are_rejected(secret: dict[str, Any]) -> None:
    with pytest.raises(ConfigError):
        auth_from_credential(secret)


def test_status_codes_map_to_job_errors() -> None:
    def resp(status: int, headers: dict[str, str] | None = None) -> httpx.Response:
        return httpx.Response(status, headers=headers or {})

    map_http_status(resp(200))
    with pytest.raises(AuthError):
        map_http_status(resp(401))
    with pytest.raises(AuthError):
        map_http_status(resp(403))
    with pytest.raises(ConfigError) as redirect:
        map_http_status(resp(302, {"location": "http://169.254.169.254/"}))
    assert redirect.value.code == "redirect_not_allowed"
    with pytest.raises(ConfigError):
        map_http_status(resp(404))
    with pytest.raises(TransientError) as limited:
        map_http_status(resp(429, {"retry-after": "30"}))
    assert limited.value.retry_after == 30
    with pytest.raises(TransientError):
        map_http_status(resp(503))


@pytest.mark.parametrize("address", ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "::1", "fd00::1"])
def test_pinned_backend_refuses_internal_addresses(monkeypatch: pytest.MonkeyPatch, address: str) -> None:
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))]
    )
    with pytest.raises(ConfigError) as exc:
        PinnedBackend(allow_private=False).connect_tcp("api.example.com", 443)
    assert exc.value.code == "host_not_allowed"


def test_pinned_backend_connects_to_the_address_it_checked(monkeypatch: pytest.MonkeyPatch) -> None:
    import httpcore

    monkeypatch.setattr(
        socket, "getaddrinfo", lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
    )
    seen: list[str] = []

    def fake_connect(self: Any, host: str, *args: Any, **kwargs: Any) -> None:
        seen.append(host)

    monkeypatch.setattr(httpcore.SyncBackend, "connect_tcp", fake_connect)
    PinnedBackend(allow_private=False).connect_tcp("api.example.com", 443)
    assert seen == ["93.184.216.34"]


def test_unresolvable_host_is_retryable(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*_a: Any, **_k: Any) -> None:
        raise socket.gaierror("nope")

    monkeypatch.setattr(socket, "getaddrinfo", boom)
    with pytest.raises(TransientError):
        PinnedBackend(allow_private=False).connect_tcp("nope.invalid", 443)
