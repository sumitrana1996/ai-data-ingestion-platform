"""Turns file bytes into structured blocks (headings, paragraphs, pages) for the chunker.

Supported: plain text, Markdown, HTML, PDF with a text layer, DOCX. Anything else, or a
file with no extractable text (for example a scanned PDF), raises ItemError: that one
file is counted as failed and the job carries on, ending PARTIAL.

The interface is one function, so a richer parser such as Docling can replace a format
later without touching the pipeline.
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass
from pathlib import PurePosixPath

from .chunking import Block


class ItemError(Exception):
    """A problem with one file. It never fails the whole job."""

    def __init__(self, message: str, *, code: str = "unsupported_content") -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Extracted:
    title: str | None
    mime_type: str
    blocks: list[Block]


_TEXT = {".txt", ".text", ".log", ".csv"}
_MARKDOWN = {".md", ".markdown"}
_HTML = {".html", ".htm"}
_PARAGRAPH_BREAK = re.compile(r"\n\s*\n")


def extract(data: bytes, filename: str) -> Extracted:
    suffix = PurePosixPath(filename).suffix.lower()
    stem = PurePosixPath(filename).stem or filename
    if suffix in _TEXT:
        return Extracted(stem, "text/plain", _text_blocks(_decode(data)))
    if suffix in _MARKDOWN:
        return Extracted(stem, "text/markdown", _markdown_blocks(_decode(data)))
    if suffix in _HTML:
        return _html(data, stem)
    if suffix == ".pdf":
        return _pdf(data, stem)
    if suffix == ".docx":
        return _docx(data, stem)
    raise ItemError(f"Unsupported file type '{suffix or filename}'", code="unsupported_format")


def _decode(data: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-16") if data[:2] in (b"\xff\xfe", b"\xfe\xff") else ("utf-8-sig",):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")  # never fails; better than dropping a legacy text file


def _require_text(blocks: list[Block], what: str) -> list[Block]:
    if not any(b.text.strip() for b in blocks):
        raise ItemError(f"No extractable text in {what}", code="no_text")
    return blocks


def _text_blocks(text: str) -> list[Block]:
    parts = [p.strip() for p in _PARAGRAPH_BREAK.split(text.replace("\r\n", "\n"))]
    return _require_text([Block(p) for p in parts if p], "text file")


def _markdown_blocks(text: str) -> list[Block]:
    blocks: list[Block] = []
    paragraph: list[str] = []
    in_fence = False

    def flush() -> None:
        if paragraph:
            blocks.append(Block("\n".join(paragraph).strip()))
            paragraph.clear()

    for line in text.replace("\r\n", "\n").split("\n"):
        if line.strip().startswith("```"):
            in_fence = not in_fence
            paragraph.append(line)
            continue
        heading = None if in_fence else re.match(r"^(#{1,6})\s+(.*?)\s*#*\s*$", line)
        if heading:
            flush()
            blocks.append(Block(heading.group(2), "heading", level=len(heading.group(1))))
        elif not line.strip() and not in_fence:
            flush()
        else:
            paragraph.append(line)
    flush()
    return _require_text(blocks, "markdown file")


def _html(data: bytes, stem: str) -> Extracted:
    from bs4 import BeautifulSoup, Tag

    soup = BeautifulSoup(_decode(data), "html.parser")
    for tag in soup(["script", "style", "noscript", "template", "svg"]):
        tag.decompose()
    title = soup.title.get_text(strip=True) if soup.title else None
    blocks: list[Block] = []
    root = soup.body or soup
    for el in root.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "pre", "tr", "blockquote"]):
        if not isinstance(el, Tag):
            continue
        if el.name in ("p", "li", "blockquote") and el.find(["p", "li", "blockquote"]):
            continue  # its children are visited on their own
        text = _tidy(el.get_text(" ", strip=True))
        if not text:
            continue
        if el.name[0] == "h" and el.name[1:].isdigit():
            blocks.append(Block(text, "heading", level=int(el.name[1])))
        else:
            blocks.append(Block(text))
    return Extracted(title or stem, "text/html", _require_text(blocks, "HTML file"))


def _tidy(text: str) -> str:
    """Joins inline fragments with single spaces and removes the space this leaves before punctuation."""
    text = re.sub(r"\s+", " ", text).strip()
    return re.sub(r"\s+([.,;:!?)\]])", r"\1", re.sub(r"([(\[])\s+", r"\1", text))


def _pdf(data: bytes, stem: str) -> Extracted:
    from pypdf import PdfReader
    from pypdf.errors import PyPdfError

    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise ItemError("PDF is password protected", code="encrypted")
        blocks: list[Block] = []
        for number, page in enumerate(reader.pages, start=1):
            for part in _PARAGRAPH_BREAK.split(page.extract_text() or ""):
                text = re.sub(r"\s+", " ", part).strip()
                if text:
                    blocks.append(Block(text, page=number))
        title = (reader.metadata.title if reader.metadata else None) or stem
    except ItemError:
        raise
    except (PyPdfError, ValueError, KeyError, OSError) as err:
        raise ItemError(f"Could not read PDF ({type(err).__name__})", code="corrupt") from err
    return Extracted(title, "application/pdf", _require_text(blocks, "PDF (scanned PDFs need OCR)"))


def _docx(data: bytes, stem: str) -> Extracted:
    from docx import Document

    try:
        doc = Document(io.BytesIO(data))
    except Exception as err:  # python-docx raises several unrelated types for bad zips and XML
        raise ItemError(f"Could not read DOCX ({type(err).__name__})", code="corrupt") from err
    blocks: list[Block] = []
    for para in doc.paragraphs:
        text = para.text.strip()
        if not text:
            continue
        style = (para.style.name if para.style is not None else "") or ""
        match = re.match(r"Heading (\d)", style)
        if match or style == "Title":
            blocks.append(Block(text, "heading", level=int(match.group(1)) if match else 1))
        else:
            blocks.append(Block(text))
    for table in doc.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells if c.text.strip()]
            if cells:
                blocks.append(Block(" | ".join(cells)))
    title = doc.core_properties.title or stem
    return Extracted(
        title,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        _require_text(blocks, "DOCX file"),
    )
