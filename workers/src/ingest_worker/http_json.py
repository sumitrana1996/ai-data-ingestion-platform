"""Small JSON-over-HTTP helper shared by the app connectors (Confluence, Google Drive).

Every request goes through a client built by `build_client`, so addresses are checked when the socket
connects, redirects are refused, and responses are size-capped.
"""

from __future__ import annotations

import json
import time
from typing import Any

import httpx

from .errors import ConfigError, TransientError
from .rest_processor import MAX_RESPONSE_BYTES, map_http_status


def read_body(client: httpx.Client, method: str, url: str, service: str, **kwargs: Any) -> bytes:
    """Sends a request and returns the capped response body, mapping HTTP failures to job errors."""
    slug = service.lower().replace(" ", "_")
    try:
        with client.stream(method, url, **kwargs) as response:
            if response.status_code == 404:
                raise ConfigError(f"{service} could not find the requested content", code=f"{slug}_not_found")
            if response.status_code == 403 and response.headers.get("x-ratelimit-remaining") == "0":
                reset = response.headers.get("x-ratelimit-reset", "")
                wait = max(1.0, float(reset) - time.time()) if reset.isdigit() else None
                raise TransientError(f"{service} rate limit reached", code=f"{slug}_rate_limited", retry_after=wait)
            map_http_status(response)
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > MAX_RESPONSE_BYTES:
                    raise ConfigError(f"{service} returned an unexpectedly large response", code="response_too_large")
            return bytes(data)
    except httpx.TransportError as err:
        raise TransientError(f"Could not reach {service} ({type(err).__name__})", code=f"{slug}_unreachable") from err


def request_json(client: httpx.Client, method: str, url: str, service: str, **kwargs: Any) -> dict[str, Any]:
    slug = service.lower().replace(" ", "_")
    body = read_body(client, method, url, service, **kwargs)
    try:
        parsed = json.loads(body)
    except ValueError as err:
        raise TransientError(f"{service} returned an unreadable response", code=f"{slug}_bad_response") from err
    if not isinstance(parsed, dict):
        raise TransientError(f"{service} returned an unexpected response", code=f"{slug}_bad_response")
    return parsed
