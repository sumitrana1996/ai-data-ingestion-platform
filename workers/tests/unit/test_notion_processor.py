from __future__ import annotations

from ingest_worker.notion_processor import blocks_to_text_blocks, page_title, rich_text


def rt(text: str) -> list[dict[str, str]]:
    return [{"plain_text": text}]


def test_rich_text_joins_fragments_and_ignores_bad_input() -> None:
    assert rich_text([{"plain_text": "Hello "}, {"plain_text": "world"}]) == "Hello world"
    assert rich_text(None) == ""
    assert rich_text([{"no": "text"}, "junk"]) == ""


def test_page_title_reads_the_title_property() -> None:
    page = {"properties": {"Tags": {"type": "multi_select"}, "Name": {"type": "title", "title": rt("Refund policy")}}}
    assert page_title(page) == "Refund policy"
    assert page_title({"properties": {}}) == ""
    assert page_title({}) == ""


def test_blocks_become_headings_and_paragraphs_and_skip_media() -> None:
    blocks = [
        {"type": "heading_2", "heading_2": {"rich_text": rt("Eligibility")}},
        {"type": "paragraph", "paragraph": {"rich_text": rt("30 days.")}},
        {"type": "to_do", "to_do": {"rich_text": rt("File form"), "checked": True}},
        {"type": "to_do", "to_do": {"rich_text": rt("Wait"), "checked": False}},
        {"type": "image", "image": {"type": "external"}},
        {"type": "paragraph", "paragraph": {"rich_text": []}},
        {"type": "paragraph"},
        {"nope": 1},
    ]
    out = blocks_to_text_blocks(blocks)
    assert [(b.kind, b.level, b.text) for b in out] == [
        ("heading", 2, "Eligibility"),
        ("paragraph", 1, "30 days."),
        ("paragraph", 1, "[x] File form"),
        ("paragraph", 1, "[ ] Wait"),
    ]
