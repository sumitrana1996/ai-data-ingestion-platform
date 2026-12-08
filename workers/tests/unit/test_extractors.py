import io

import pytest
from docx import Document

from ingest_worker.extractors import ItemError, extract


def minimal_pdf(pages: list[str]) -> bytes:
    """Builds a small valid PDF with a text layer, one page per string."""
    objects: list[bytes] = []
    kids = " ".join(f"{3 + i * 2} 0 R" for i in range(len(pages)))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode())
    font_id = 3 + len(pages) * 2
    for i, text in enumerate(pages):
        content = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {4 + i * 2} 0 R "
            f"/Resources << /Font << /F1 {font_id} 0 R >> >> >>".encode()
        )
        objects.append(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for n, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(f"{n} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode())
    out.write(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return out.getvalue()


def make_docx() -> bytes:
    doc = Document()
    doc.core_properties.title = "Employee handbook"
    doc.add_heading("Leave policy", level=1)
    doc.add_paragraph("Employees receive 25 days of paid leave.")
    doc.add_heading("Sick leave", level=2)
    doc.add_paragraph("")
    doc.add_paragraph("Provide a doctor's note after three days.")
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text, table.cell(0, 1).text = "Tier", "Days"
    table.cell(1, 0).text, table.cell(1, 1).text = "Senior", "30"
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_plain_text_splits_on_blank_lines_and_handles_crlf() -> None:
    result = extract(b"First paragraph.\r\n\r\nSecond one\nstill second.\r\n\r\n\r\nThird.", "notes.txt")
    assert [b.text for b in result.blocks] == ["First paragraph.", "Second one\nstill second.", "Third."]
    assert result.title == "notes" and result.mime_type == "text/plain"


def test_text_decoding_handles_bom_utf16_and_latin1() -> None:
    assert extract("﻿café".encode(), "a.txt").blocks[0].text == "café"
    assert extract("héllo".encode("utf-16"), "a.txt").blocks[0].text == "héllo"
    assert extract("café".encode("latin-1"), "a.txt").blocks[0].text == "café"


def test_markdown_headings_levels_and_code_fences() -> None:
    md = "# Title\n\nIntro.\n\n## Part\n\n```\n# not a heading\n\ncode\n```\n\nEnd."
    blocks = extract(md.encode(), "doc.md").blocks
    assert [(b.kind, b.level, b.text) for b in blocks[:3]] == [
        ("heading", 1, "Title"),
        ("paragraph", 1, "Intro."),
        ("heading", 2, "Part"),
    ]
    assert any("# not a heading" in b.text and b.kind == "paragraph" for b in blocks)


def test_html_extracts_headings_and_text_and_drops_scripts() -> None:
    html = (
        "<html><head><title>Refunds</title><style>p{}</style></head><body>"
        "<script>alert('x')</script><h1>Refund policy</h1><p>Within <b>30</b> days.</p>"
        "<ul><li>Keep receipt</li></ul><table><tr><td>Item</td><td>Days</td></tr></table></body></html>"
    )
    result = extract(html.encode(), "policy.html")
    assert result.title == "Refunds"
    assert [(b.kind, b.text) for b in result.blocks] == [
        ("heading", "Refund policy"),
        ("paragraph", "Within 30 days."),
        ("paragraph", "Keep receipt"),
        ("paragraph", "Item Days"),
    ]


def test_pdf_text_is_extracted_per_page() -> None:
    result = extract(minimal_pdf(["Page one text", "Page two text"]), "report.pdf")
    assert [(b.page, b.text) for b in result.blocks] == [(1, "Page one text"), (2, "Page two text")]
    assert result.mime_type == "application/pdf"


def test_pdf_without_text_is_reported_as_needing_ocr() -> None:
    with pytest.raises(ItemError, match="OCR") as err:
        extract(minimal_pdf([""]), "scan.pdf")
    assert err.value.code == "no_text"


def test_corrupt_pdf_is_an_item_error_not_a_crash() -> None:
    with pytest.raises(ItemError) as err:
        extract(b"%PDF-1.4 this is not really a pdf", "bad.pdf")
    assert err.value.code == "corrupt"


def test_docx_headings_paragraphs_and_tables() -> None:
    result = extract(make_docx(), "handbook.docx")
    assert result.title == "Employee handbook"
    kinds = [(b.kind, b.level, b.text) for b in result.blocks]
    assert kinds[0] == ("heading", 1, "Leave policy")
    assert ("heading", 2, "Sick leave") in kinds
    assert ("paragraph", 1, "Provide a doctor's note after three days.") in kinds
    assert ("paragraph", 1, "Senior | 30") in kinds
    assert not any(b.text == "" for b in result.blocks)


def test_corrupt_docx_is_an_item_error() -> None:
    with pytest.raises(ItemError) as err:
        extract(b"PK\x03\x04 garbage", "bad.docx")
    assert err.value.code == "corrupt"


@pytest.mark.parametrize("name", ["image.png", "archive.zip", "noextension", "legacy.doc"])
def test_unsupported_types_are_item_errors(name: str) -> None:
    with pytest.raises(ItemError) as err:
        extract(b"data", name)
    assert err.value.code == "unsupported_format"


def test_empty_files_are_item_errors() -> None:
    for name in ("a.txt", "a.md", "a.html"):
        with pytest.raises(ItemError):
            extract(b"   \n\n  ", name)


def test_extension_matching_ignores_case() -> None:
    assert extract(b"hello", "README.TXT").blocks[0].text == "hello"
