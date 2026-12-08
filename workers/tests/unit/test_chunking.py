from itertools import pairwise

import pytest

from ingest_worker.chunking import Block, chunk_blocks


def paragraphs(n: int, words: int = 40) -> list[Block]:
    return [Block(" ".join(f"word{i}-{j}" for j in range(words))) for i in range(n)]


def test_empty_and_blank_input_produces_no_chunks() -> None:
    assert chunk_blocks([]) == []
    assert chunk_blocks([Block("   "), Block("")]) == []


def test_small_document_is_one_chunk() -> None:
    chunks = chunk_blocks([Block("Hello world."), Block("Second paragraph.")])
    assert len(chunks) == 1
    assert chunks[0].text == "Hello world.\n\nSecond paragraph."
    assert chunks[0].ordinal == 0


def test_chunks_respect_the_size_limit_and_are_numbered_in_order() -> None:
    chunks = chunk_blocks(paragraphs(30), max_chars=800, overlap_chars=100)
    assert len(chunks) > 3
    assert [c.ordinal for c in chunks] == list(range(len(chunks)))
    assert all(len(c.text) <= 800 + 100 + 2 for c in chunks)  # size limit plus carried overlap


def test_consecutive_chunks_overlap() -> None:
    chunks = chunk_blocks(paragraphs(12), max_chars=600, overlap_chars=120)
    for before, after in pairwise(chunks):
        assert before.text[-60:] in after.text  # the carried tail starts at a word boundary


def test_headings_start_a_new_chunk_and_build_the_heading_path() -> None:
    chunks = chunk_blocks(
        [
            Block("Handbook", "heading", level=1),
            Block("Intro text."),
            Block("Leave policy", "heading", level=2),
            Block("Employees get 25 days."),
            Block("Sick leave", "heading", level=2),
            Block("See a doctor."),
        ]
    )
    assert [c.metadata["heading_path"] for c in chunks] == [
        ["Handbook"],
        ["Handbook", "Leave policy"],
        ["Handbook", "Sick leave"],
    ]
    assert "Employees get 25 days." in chunks[1].text and "doctor" not in chunks[1].text


def test_no_overlap_is_carried_across_a_heading() -> None:
    chunks = chunk_blocks([Block("A" * 50), Block("Next", "heading"), Block("B" * 50)], overlap_chars=20)
    assert "A" not in chunks[1].text


def test_page_range_is_recorded() -> None:
    chunks = chunk_blocks([Block("a", page=3), Block("b", page=4), Block("c", page=4)])
    assert chunks[0].metadata["page_start"] == 3 and chunks[0].metadata["page_end"] == 4


def test_long_paragraph_is_split_at_sentences() -> None:
    sentence = "This sentence is exactly forty-two chars. "
    chunks = chunk_blocks([Block(sentence * 100)], max_chars=500, overlap_chars=0)
    assert len(chunks) > 5
    assert all(c.text.endswith(".") for c in chunks)


def test_giant_token_is_hard_split_without_looping() -> None:
    chunks = chunk_blocks([Block("x" * 5000)], max_chars=1000, overlap_chars=0)
    assert [len(c.text) for c in chunks] == [1000] * 5


def test_identical_text_has_identical_hash_and_different_text_does_not() -> None:
    a, b = chunk_blocks([Block("same")])[0], chunk_blocks([Block("same")])[0]
    c = chunk_blocks([Block("different")])[0]
    assert a.content_hash == b.content_hash != c.content_hash


def test_chunking_is_deterministic() -> None:
    blocks = paragraphs(20)
    assert chunk_blocks(blocks, 700, 100) == chunk_blocks(blocks, 700, 100)


@pytest.mark.parametrize(("size", "overlap"), [(100, 0), (1000, 600), (1000, -1)])
def test_invalid_settings_are_rejected(size: int, overlap: int) -> None:
    with pytest.raises(ValueError, match="max_chars"):
        chunk_blocks([Block("x")], size, overlap)


def test_overlap_does_not_start_mid_word() -> None:
    chunks = chunk_blocks(paragraphs(12), max_chars=600, overlap_chars=120)
    for after in chunks[1:]:
        assert after.text.split()[0].startswith("word")


def test_no_chunk_is_only_a_repeat_of_the_previous_chunk_tail() -> None:
    chunks = chunk_blocks([Block("Short paragraph one."), Block("y" * 900), Block("tail.")], 500, 100)
    for before, after in pairwise(chunks):
        assert after.text not in before.text
