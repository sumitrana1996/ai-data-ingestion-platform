"""Syncs Slack channel conversations into the index, read-only.

The customer creates a Slack app with a bot token (scopes channels:read, channels:history, and optionally
groups:read, groups:history, users:read), installs it, and invites the bot to the channels to index. Each
channel and UTC day becomes one document, with thread replies included under their parent message. A run
reads the last `days` days of each channel; days whose text is unchanged cost no embeddings, and days that
fall out of the window or channels the bot has left leave the index. Slack rate limits are strict, so the
processor paces itself and treats HTTP 429 as a retryable error that honours Retry-After.
"""

from __future__ import annotations

import re
import time
from datetime import UTC, datetime
from typing import Any

import httpx
import structlog

from .chunking import Block
from .errors import AuthError, ConfigError, TransientError
from .http_json import request_json
from .indexer import Indexer, Scope
from .processing import Counters, StageReporter
from .queue import ClaimedJob
from .rest_processor import build_client
from .row_sync import RowSyncBase

log = structlog.get_logger()

SLACK_URL = "https://slack.com/api"
DEFAULT_DAYS = 30
MAX_DAYS = 365
DEFAULT_MAX_MESSAGES = 20_000
MAX_CHANNELS = 500
_CHANNEL_ID = re.compile(r"^[CG][A-Z0-9]{2,20}$")
_AUTH_ERRORS = {"invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "no_permission"}
_SKIPPED_SUBTYPES = {
    "channel_join",
    "channel_leave",
    "channel_topic",
    "channel_purpose",
    "channel_name",
    "channel_archive",
    "channel_unarchive",
    "group_join",
    "group_leave",
    "pinned_item",
}
_MENTION = re.compile(r"<@([UW][A-Z0-9]+)(?:\|[^>]*)?>")
_CHANNEL_REF = re.compile(r"<#[CG][A-Z0-9]+\|([^>]+)>")
_LINK = re.compile(r"<(https?://[^|>]+)(?:\|([^>]+))?>")
_SPECIAL = re.compile(r"<!(here|channel|everyone)(?:\|[^>]*)?>")


def clean_text(text: str, users: dict[str, str]) -> str:
    """Turns Slack's markup (<@U1>, <#C1|name>, <url|label>) into plain text."""
    text = _MENTION.sub(lambda m: "@" + users.get(m.group(1), m.group(1)), text)
    text = _CHANNEL_REF.sub(lambda m: "#" + m.group(1), text)
    text = _LINK.sub(lambda m: m.group(2) or m.group(1), text)
    text = _SPECIAL.sub(lambda m: "@" + m.group(1), text)
    return text.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").strip()


def parse_config(raw: dict[str, Any]) -> tuple[list[str], int, int]:
    channels = raw.get("channel_ids") or []
    if (
        not isinstance(channels, list)
        or len(channels) > MAX_CHANNELS
        or not all(isinstance(c, str) and _CHANNEL_ID.match(c) for c in channels)
    ):
        raise ConfigError("channel_ids must be Slack channel ids like C0123ABCD", code="invalid_channel_ids")
    days = int(raw.get("days", DEFAULT_DAYS))
    if not 1 <= days <= MAX_DAYS:
        raise ConfigError(f"days must be between 1 and {MAX_DAYS}", code="invalid_days")
    return channels, days, int(raw.get("max_messages") or DEFAULT_MAX_MESSAGES)


class SlackProcessor(RowSyncBase):
    connector_version = "1.0.0"

    def __init__(self, *args: Any, base_url: str = SLACK_URL, pause: float = 1.2, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.base_url = base_url
        self.pause = pause

    def run(self, job: ClaimedJob, report: StageReporter) -> Counters:
        wanted, days, max_messages = parse_config(job.source_config or {})
        scope = Scope(job.organization_id, job.project_id, job.source_id)
        counters: Counters = {"discovered": 0, "skipped": 0, "indexed": 0, "deleted": 0, "failed": 0, "chunks": 0}
        token = self._token(job)
        seen: set[str] = set()
        cutoff = time.time() - days * 86_400

        with (
            self.pool.connection() as conn,
            build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client,
        ):
            indexer = Indexer(conn)
            known = indexer.known_versions(scope)
            report("EXTRACTING", counters)
            users = self._users(client)
            for channel_id, name in self._channels(client, wanted):
                by_day = self._messages_by_day(client, channel_id, cutoff, max_messages, users)
                for day, lines in sorted(by_day.items()):
                    counters["discovered"] += 1
                    external_id = f"{channel_id}:{day}"
                    seen.add(external_id)
                    blocks = [Block(f"#{name} {day}", kind="heading", level=1), *(Block(line) for line in lines)]
                    self.index_row(indexer, scope, known, counters, external_id, blocks)
                report("NORMALIZING", counters)

            report("INDEXING", counters)
            for external_id in indexer.active_external_ids(scope) - seen:
                if indexer.delete_document(scope, external_id):
                    counters["deleted"] += 1
            self.record_progress(conn, job, "slack", {"days": counters["discovered"]}, counters)
        return counters

    def test(self, job: ClaimedJob) -> Counters:
        wanted, _, _ = parse_config(job.source_config or {})
        token = self._token(job)
        with build_client(allow_private=self.allow_private_hosts, headers=self._headers(token), auth=None) as client:
            self._call(client, "auth.test", {})
            found = 0
            for _ in self._channels(client, wanted):
                found += 1
        return {"ok": 1, "channels": found}

    # -- helpers --------------------------------------------------------------------------------------------

    def _token(self, job: ClaimedJob) -> str:
        secret = self.load_credential(job, required=True)
        token = secret.get("token")
        if not isinstance(token, str) or not token:
            raise ConfigError("Stored credentials are incomplete", code="credential_unreadable")
        return token

    @staticmethod
    def _headers(token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}", "Accept": "application/json"}

    def _call(self, client: httpx.Client, method: str, params: dict[str, str]) -> dict[str, Any]:
        time.sleep(self.pause)
        data = request_json(client, "GET", f"{self.base_url}/{method}", "Slack", params=params)
        if data.get("ok") is True:
            return data
        error = str(data.get("error", "unknown_error"))
        if error in _AUTH_ERRORS:
            raise AuthError("Slack rejected the token", code="slack_auth_failed")
        if error in ("ratelimited", "rate_limited"):
            raise TransientError("Slack is rate limiting requests", code="slack_rate_limited")
        if error in ("fatal_error", "internal_error", "service_unavailable", "request_timeout"):
            raise TransientError("Slack is temporarily unavailable", code="slack_unavailable")
        if error == "missing_scope":
            raise ConfigError(
                f"The Slack token is missing a scope for {method}: {data.get('needed', 'see the setup guide')}",
                code="slack_missing_scope",
            )
        raise ConfigError(f"Slack returned an error for {method}: {error}", code="slack_request_rejected")

    def _users(self, client: httpx.Client) -> dict[str, str]:
        """User id to display name, best effort: without the users:read scope ids are shown instead."""
        names: dict[str, str] = {}
        cursor = ""
        try:
            while True:
                data = self._call(client, "users.list", {"limit": "200", **({"cursor": cursor} if cursor else {})})
                for u in data.get("members", []):
                    if isinstance(u, dict) and u.get("id"):
                        profile = u.get("profile") or {}
                        names[str(u["id"])] = str(
                            profile.get("display_name") or u.get("real_name") or u.get("name") or u["id"]
                        )
                cursor = str((data.get("response_metadata") or {}).get("next_cursor") or "")
                if not cursor or len(names) > 50_000:
                    return names
        except ConfigError as err:
            if err.code != "slack_missing_scope":
                raise
            return names

    def _channels(self, client: httpx.Client, wanted: list[str]) -> Any:
        if wanted:
            for channel_id in wanted:
                info = self._call(client, "conversations.info", {"channel": channel_id})
                yield channel_id, str((info.get("channel") or {}).get("name") or channel_id)
            return
        cursor = ""
        count = 0
        while True:
            params = {"types": "public_channel,private_channel", "exclude_archived": "true", "limit": "200"}
            if cursor:
                params["cursor"] = cursor
            data = self._call(client, "conversations.list", params)
            for c in data.get("channels", []):
                if isinstance(c, dict) and c.get("id") and c.get("is_member"):
                    count += 1
                    if count > MAX_CHANNELS:
                        raise ConfigError(
                            f"The bot is in more than {MAX_CHANNELS} channels", code="channel_limit_exceeded"
                        )
                    yield str(c["id"]), str(c.get("name") or c["id"])
            cursor = str((data.get("response_metadata") or {}).get("next_cursor") or "")
            if not cursor:
                return

    def _messages_by_day(
        self, client: httpx.Client, channel_id: str, cutoff: float, max_messages: int, users: dict[str, str]
    ) -> dict[str, list[str]]:
        days: dict[str, list[str]] = {}
        total = 0
        cursor = ""
        messages: list[dict[str, Any]] = []
        while True:
            params = {"channel": channel_id, "oldest": f"{cutoff:.6f}", "limit": "200"}
            if cursor:
                params["cursor"] = cursor
            data = self._call(client, "conversations.history", params)
            messages.extend(m for m in data.get("messages", []) if isinstance(m, dict))
            cursor = str((data.get("response_metadata") or {}).get("next_cursor") or "")
            if not data.get("has_more") or not cursor:
                break
            if len(messages) > max_messages:
                break
        messages.sort(key=lambda m: float(m.get("ts", 0)))
        for message in messages:
            for line_ts, line in self._render(client, channel_id, message, users):
                total += 1
                if total > max_messages:
                    raise ConfigError(
                        f"More than {max_messages} messages in one channel; lower days or raise max_messages",
                        code="message_limit_exceeded",
                    )
                day = datetime.fromtimestamp(line_ts, UTC).strftime("%Y-%m-%d")
                days.setdefault(day, []).append(line)
        return days

    def _render(
        self, client: httpx.Client, channel_id: str, message: dict[str, Any], users: dict[str, str]
    ) -> list[tuple[float, str]]:
        out: list[tuple[float, str]] = []
        line = self._line(message, users, indent="")
        if line:
            out.append((float(message["ts"]), line))
        if int(message.get("reply_count") or 0) > 0 and message.get("thread_ts") == message.get("ts"):
            cursor = ""
            while True:
                params = {"channel": channel_id, "ts": str(message["ts"]), "limit": "200"}
                if cursor:
                    params["cursor"] = cursor
                data = self._call(client, "conversations.replies", params)
                for reply in data.get("messages", []):
                    if isinstance(reply, dict) and reply.get("ts") != message.get("ts"):
                        text = self._line(reply, users, indent="  ↳ ")
                        if text:
                            out.append((float(reply["ts"]), text))
                cursor = str((data.get("response_metadata") or {}).get("next_cursor") or "")
                if not data.get("has_more") or not cursor:
                    break
        return out

    @staticmethod
    def _line(message: dict[str, Any], users: dict[str, str], indent: str) -> str:
        if message.get("subtype") in _SKIPPED_SUBTYPES or not isinstance(message.get("text"), str):
            return ""
        text = clean_text(message["text"], users)
        if not text or "ts" not in message:
            return ""
        who = users.get(str(message.get("user", "")), str(message.get("user") or message.get("username") or "bot"))
        when = datetime.fromtimestamp(float(message["ts"]), UTC).strftime("%H:%M")
        return f"{indent}{when} {who}: {text}"
