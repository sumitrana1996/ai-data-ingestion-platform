"""Splits extracted text into chunks for embedding.

Strategy: keep paragraphs together, start a new chunk at a heading, and only split
inside a paragraph when it alone exceeds the size limit. Chunks overlap a little so
a sentence that straddles a boundary is still found. Each chunk keeps its heading
path and page number so search results can cite where the text came from.

Sizes are in characters (roughly 4 per token), which keeps this dependency-free.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

DEFAULT_MAX_CHARS = 1800
DEFAULT_OVERLAP_CHARS = 200


@dataclass(frozen=True)
class Block:
    """A unit of extracted text: a paragraph, list item, table or heading."""

    text: str
    kind: str = "paragraph"  # "heading" starts a new chunk
    page: int | None = None
    level: int = 1  # heading depth, 1 = top


@dataclass(frozen=True)
class Chunk:
    ordinal: int
    text: str
    content_hash: str
    metadata: dict[str, object] = field(default_factory=dict)


def chunk_blocks(
    blocks: list[Block],
    max_chars: int = DEFAULT_MAX_CHARS,
    overlap_chars: int = DEFAULT_OVERLAP_CHARS,
) -> list[Chunk]:
    if max_chars < 200 or not 0 <= overlap_chars < max_chars // 2:
        raise ValueError("max_chars must be >= 200 and overlap_chars < max_chars / 2")

    chunks: list[Chunk] = []
    headings: list[tuple[int, str]] = []
    buffer: list[str] = []
    buffer_pages: list[int] = []
    size = 0
    fresh = False  # True once the buffer holds text beyond the overlap carried from the last chunk

    def path() -> list[str]:
        return [h for _, h in headings]

    def flush() -> None:
        nonlocal buffer, buffer_pages, size, fresh
        text = "\n\n".join(buffer).strip()
        if text and fresh:
            meta: dict[str, object] = {"heading_path": path()}
            if buffer_pages:
                meta["page_start"], meta["page_end"] = min(buffer_pages), max(buffer_pages)
            chunks.append(Chunk(len(chunks), text, _hash(text), meta))
        # Carry the tail of the finished chunk into the next one as overlap.
        tail = _overlap_tail(text, overlap_chars) if fresh else ""
        buffer, buffer_pages, size, fresh = ([tail] if tail else []), [], len(tail), False

    for block in blocks:
        text = block.text.strip()
        if not text:
            continue
        if block.kind == "heading":
            flush()
            buffer, size = [], 0  # no overlap across a heading: it is a topic change
            fresh = True
            headings[:] = [(lvl, h) for lvl, h in headings if lvl < block.level] + [(block.level, text)]
            buffer.append(text)
            size = len(text)
            if block.page is not None:
                buffer_pages.append(block.page)
            continue
        for piece in _split_long(text, max_chars):
            if size and size + len(piece) + 2 > max_chars:
                flush()
            buffer.append(piece)
            size += len(piece) + 2
            fresh = True
            if block.page is not None:
                buffer_pages.append(block.page)
    flush()  # skipped when only carried overlap remains, so no chunk is a pure repeat
    return chunks


def _overlap_tail(text: str, overlap_chars: int) -> str:
    """The last ~overlap_chars of a chunk, starting at a word boundary."""
    if not overlap_chars or not text:
        return ""
    tail = text[-overlap_chars:]
    if len(text) > overlap_chars and not text[-overlap_chars - 1].isspace():
        cut = tail.find(" ")
        tail = tail[cut + 1 :] if 0 <= cut < len(tail) - 1 else tail
    return tail.strip()


_SENTENCE = re.compile(r"(?<=[.!?])\s+")


def _split_long(text: str, max_chars: int) -> list[str]:
    """Splits one oversized paragraph at sentence ends, then by words, never mid-word."""
    if len(text) <= max_chars:
        return [text]
    pieces: list[str] = []
    current = ""
    for sentence in _SENTENCE.split(text):
        for part in _split_words(sentence, max_chars):
            if current and len(current) + len(part) + 1 > max_chars:
                pieces.append(current)
                current = part
            else:
                current = f"{current} {part}".strip()
    if current:
        pieces.append(current)
    return pieces


def _split_words(text: str, max_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]
    out: list[str] = []
    current = ""
    for word in text.split():
        while len(word) > max_chars:  # a single enormous token, such as a long URL or base64
            if current:
                out.append(current)
                current = ""
            out.append(word[:max_chars])
            word = word[max_chars:]
        if current and len(current) + len(word) + 1 > max_chars:
            out.append(current)
            current = word
        else:
            current = f"{current} {word}".strip()
    if current:
        out.append(current)
    return out


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()
