from __future__ import annotations

import pytest

from ingest_worker.errors import ConfigError
from ingest_worker.github_processor import doc_suffix, markdown_blocks, parse_config


def test_config_defaults_and_validation() -> None:
    api, repos, include, max_items = parse_config({"repos": ["a/b", "a/b", "c/d.e"]}, allow_insecure=False)
    assert (api, repos, include, max_items) == ("https://api.github.com", ["a/b", "c/d.e"], ("docs", "issues"), 5000)
    assert parse_config({"repos": ["a/b"], "include": ["issues"]}, allow_insecure=False)[2] == ("issues",)
    custom = parse_config({"repos": ["a/b"], "api_url": "https://ghe.example.com/api/v3/"}, allow_insecure=False)
    assert custom[0] == "https://ghe.example.com/api/v3"
    bad = [
        {},
        {"repos": []},
        {"repos": "a/b"},
        {"repos": ["nope"]},
        {"repos": ["a/b/c"]},
        {"repos": ["a/b"], "include": ["code"]},
        {"repos": ["a/b"], "include": []},
        {"repos": ["a/b"], "api_url": "http://ghe.example.com"},
    ]
    for cfg in bad:
        with pytest.raises(ConfigError):
            parse_config(cfg, allow_insecure=False)
    with pytest.raises(ConfigError):
        parse_config({"repos": [f"o/r{i}" for i in range(51)]}, allow_insecure=False)


def test_doc_files_are_recognised_and_vendored_paths_skipped() -> None:
    assert doc_suffix("README.md") == ".md"
    assert doc_suffix("docs/guide.MDX") == ".md"
    assert doc_suffix("notes.rst") == ".txt"
    assert doc_suffix("a/b/c.txt") == ".txt"
    assert doc_suffix("src/main.py") is None
    assert doc_suffix("node_modules/pkg/README.md") is None
    assert doc_suffix("web/node_modules/pkg/README.md") is None
    assert doc_suffix("vendor/lib/doc.md") is None


def test_markdown_body_becomes_blocks_and_empty_gives_none() -> None:
    blocks = markdown_blocks("# Title\n\nSome text.")
    assert [b.text for b in blocks] == ["Title", "Some text."]
    assert markdown_blocks("") == [] and markdown_blocks("   \n") == []
