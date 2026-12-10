from __future__ import annotations

import pytest

from ingest_worker.confluence_processor import page_blocks, parse_base_url, space_keys
from ingest_worker.errors import ConfigError


def test_base_url_is_normalised_and_must_be_https() -> None:
    assert parse_base_url("https://acme.atlassian.net/wiki/", allow_insecure=False) == "https://acme.atlassian.net/wiki"
    assert parse_base_url("http://127.0.0.1:8080", allow_insecure=True) == "http://127.0.0.1:8080"
    with pytest.raises(ConfigError) as exc:
        parse_base_url("http://acme.atlassian.net/wiki", allow_insecure=False)
    assert exc.value.code == "insecure_url"


@pytest.mark.parametrize(
    "raw", [None, "", "acme.atlassian.net", "ftp://x.com", "https://u:p@x.com", "https://x.com/?a=1"]
)
def test_bad_base_urls_are_rejected(raw: object) -> None:
    with pytest.raises(ConfigError):
        parse_base_url(raw, allow_insecure=False)


def test_space_keys_validation() -> None:
    assert space_keys(None) == [] and space_keys([]) == []
    assert space_keys([" ENG ", "HR"]) == ["ENG", "HR"]
    for bad in ("ENG", [1], [""], ["A"] * 51):
        with pytest.raises(ConfigError):
            space_keys(bad)


def test_storage_html_becomes_a_titled_page_and_drops_scripts_and_empty_pages() -> None:
    html = (
        "<h2>Policy</h2><p>Refunds in <strong>30</strong> days.</p>"
        "<ac:structured-macro><ac:parameter>x</ac:parameter></ac:structured-macro><script>evil()</script>"
    )
    blocks = page_blocks("Handbook", html)
    assert [(b.kind, b.level) for b in blocks][:2] == [("heading", 1), ("heading", 2)]
    assert blocks[0].text == "Handbook"
    assert any("Refunds in 30 days." in b.text for b in blocks)
    assert not any("evil" in b.text for b in blocks)
    assert page_blocks("Empty", "") == []
    assert page_blocks("", "<p>x</p>")[0].text == "Untitled"
