from __future__ import annotations

import pytest

from ingest_worker.errors import ConfigError
from ingest_worker.slack_processor import SlackProcessor, clean_text, parse_config


def test_slack_markup_becomes_plain_text() -> None:
    users = {"U1": "Ana"}
    text = "Hi <@U1> see <#C9|general>, <https://x.dev/a?b=1&amp;c=2|the doc> or <https://y.dev> <!here> 1 &lt; 2"
    assert clean_text(text, users) == "Hi @Ana see #general, the doc or https://y.dev @here 1 < 2"
    assert clean_text("<@U404>", {}) == "@U404"


def test_config_defaults_and_validation() -> None:
    assert parse_config({}) == ([], 30, 20_000)
    assert parse_config({"channel_ids": ["C0123ABCD"], "days": 7, "max_messages": 50}) == (["C0123ABCD"], 7, 50)
    for bad in (
        {"channel_ids": "C1"},
        {"channel_ids": ["general"]},
        {"channel_ids": ["c0123"]},
        {"days": 0},
        {"days": 400},
    ):
        with pytest.raises(ConfigError):
            parse_config(bad)


def test_lines_skip_joins_and_non_text_and_show_time_and_author() -> None:
    line = SlackProcessor._line
    assert line({"ts": "1700000000.0", "user": "U1", "text": "hello"}, {"U1": "Ana"}, "") == "22:13 Ana: hello"
    assert line({"ts": "1700000000.0", "user": "U1", "text": "hi", "subtype": "channel_join"}, {}, "") == ""
    assert line({"ts": "1700000000.0", "user": "U1"}, {}, "") == ""
    assert line({"ts": "1700000000.0", "text": "   "}, {}, "") == ""
    assert line({"ts": "1700000000.0", "text": "x", "username": "deploybot"}, {}, "  ↳ ").startswith(
        "  ↳ 22:13 deploybot:"
    )
