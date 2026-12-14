"""Keeps OAuth access tokens fresh for connectors the user connected with the Connect button.

The API stores `{"oauth": true, "token": ..., "refresh_token": ..., "expires_at": <epoch seconds>}` as the
source's credential. Tokens that never expire (Notion, and GitHub or Slack without token rotation) carry no
`refresh_token` and are used as they are. Otherwise a token about to expire is exchanged for a new one just
before the job uses it, and the new secret is written back encrypted. Rows are locked while refreshing so two
jobs of the same source never spend a single-use refresh token twice.

The worker needs the same `<PROVIDER>_OAUTH_CLIENT_ID` and `<PROVIDER>_OAUTH_CLIENT_SECRET` as the API.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from typing import Any

import structlog
from psycopg_pool import ConnectionPool

from .crypto import decrypt_secret, encrypt_secret
from .errors import AuthError, ConfigError, TransientError

log = structlog.get_logger()

#: Refresh when fewer than this many seconds are left, so a long sync does not start on a token about to die.
REFRESH_MARGIN_SECONDS = 600


@dataclass(frozen=True)
class OAuthProvider:
    env_prefix: str
    token_url: str
    #: "basic" sends the client id and secret as HTTP Basic (Notion); "body" as form fields.
    client_auth: str = "body"
    #: Notion takes JSON, everyone else a form body.
    json_body: bool = False


PROVIDERS: dict[str, OAuthProvider] = {
    "GOOGLE_DRIVE": OAuthProvider("GOOGLE", "https://oauth2.googleapis.com/token"),
    "SLACK": OAuthProvider("SLACK", "https://slack.com/api/oauth.v2.access"),
    "GITHUB": OAuthProvider("GITHUB", "https://github.com/login/oauth/access_token"),
    "NOTION": OAuthProvider("NOTION", "https://api.notion.com/v1/oauth/token", client_auth="basic", json_body=True),
}


def needs_refresh(secret: dict[str, Any], now: float | None = None) -> bool:
    expires_at = secret.get("expires_at")
    if not secret.get("refresh_token") or not isinstance(expires_at, int | float):
        return False
    return float(expires_at) - (time.time() if now is None else now) < REFRESH_MARGIN_SECONDS


def exchange_refresh_token(source_type: str, secret: dict[str, Any], *, allow_private: bool = False) -> dict[str, Any]:
    """Calls the provider's token endpoint and returns the secret with the new access token."""
    provider = PROVIDERS.get(source_type)
    if provider is None:
        raise ConfigError("This connector cannot refresh OAuth tokens", code="oauth_unsupported")
    client_id = os.environ.get(f"{provider.env_prefix}_OAUTH_CLIENT_ID", "")
    client_secret = os.environ.get(f"{provider.env_prefix}_OAUTH_CLIENT_SECRET", "")
    if not client_id or not client_secret:
        raise ConfigError(
            f"{provider.env_prefix}_OAUTH_CLIENT_ID and {provider.env_prefix}_OAUTH_CLIENT_SECRET "
            "are not set on the worker",
            code="oauth_not_configured",
        )
    # Imported here because the connector modules import this one through row_sync.
    from .http_json import request_json
    from .rest_processor import build_client

    fields = {"grant_type": "refresh_token", "refresh_token": str(secret["refresh_token"])}
    kwargs: dict[str, Any] = {}
    if provider.client_auth == "basic":
        kwargs["auth"] = (client_id, client_secret)
    else:
        fields.update(client_id=client_id, client_secret=client_secret)
    kwargs["json" if provider.json_body else "data"] = fields
    with build_client(allow_private=allow_private, headers={"Accept": "application/json"}, auth=None) as client:
        try:
            data = request_json(client, "POST", provider.token_url, "OAuth provider", **kwargs)
        except ConfigError as err:
            if err.code == "api_request_rejected":
                raise AuthError(
                    "The provider refused to renew access; reconnect the account", code="oauth_reconnect_needed"
                ) from err
            raise
    # Slack answers 200 with {"ok": false}; GitHub answers 200 with {"error": ...}.
    token = data.get("access_token")
    if data.get("ok") is False or data.get("error") or not isinstance(token, str) or not token:
        if data.get("error") in (
            "invalid_grant",
            "bad_refresh_token",
            "invalid_refresh_token",
            "invalid_client",
            "refresh_token_expired",
        ):
            raise AuthError("Access was revoked or expired; reconnect the account", code="oauth_reconnect_needed")
        raise TransientError("The provider did not return a new access token", code="oauth_refresh_failed")
    expires_in = data.get("expires_in")
    updated = dict(secret)
    updated["token"] = token
    # Providers may rotate the refresh token; keep the old one when they do not send a new one.
    if isinstance(data.get("refresh_token"), str) and data["refresh_token"]:
        updated["refresh_token"] = data["refresh_token"]
    if isinstance(expires_in, int | float):
        updated["expires_at"] = int(time.time() + float(expires_in))
    else:
        updated.pop("expires_at", None)
    return updated


def refresh_credential(
    pool: ConnectionPool[Any],
    encryption_key: str,
    *,
    credential_id: str,
    organization_id: str,
    source_type: str,
    allow_private: bool = False,
) -> dict[str, Any]:
    """Returns the current secret, renewing and saving it first when the access token is about to expire."""
    with pool.connection() as conn, conn.transaction():
        row = conn.execute(
            "SELECT encrypted_secret FROM connector_credentials WHERE id = %s AND organization_id = %s FOR UPDATE",
            (credential_id, organization_id),
        ).fetchone()
        if row is None:
            raise AuthError("The source's credentials no longer exist", code="credential_missing")
        secret = json.loads(decrypt_secret(row[0], encryption_key))
        if not isinstance(secret, dict) or not needs_refresh(secret):
            return secret if isinstance(secret, dict) else {}
        updated = exchange_refresh_token(source_type, secret, allow_private=allow_private)
        conn.execute(
            "UPDATE connector_credentials SET encrypted_secret = %s, updated_at = now() WHERE id = %s",
            (encrypt_secret(json.dumps(updated), encryption_key), credential_id),
        )
        log.info("oauth_token_refreshed", source_type=source_type)
        return updated
