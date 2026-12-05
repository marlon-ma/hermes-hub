"""Resume conversion: file in, markdown out — and markdown out to PDF.

Two directions, both needed:

  * the owner uploads a .docx or .pdf and the pipeline needs its text, because
    tailoring works on markdown;
  * the pipeline produces tailored markdown and the ATS form needs a file.

Both run inside the personal container. DOCX is a zip of XML, so the stdlib
handles it. PDF is not parseable without a library, so extraction shells out to
`pdftotext` when the image has it and otherwise says so plainly rather than
returning a page of mojibake.

PDF *generation* is written by hand here: it emits a minimal, valid,
uncompressed PDF with the standard Helvetica faces. A resume is a page of
left-aligned text, which is exactly what that can express, and it keeps the
container's dependency list unchanged.
"""

from __future__ import annotations

import pathlib
import re
import shutil
import subprocess
import zipfile

MAX_CHARS = 200000


class ConversionError(RuntimeError):
    """Conversion failed, with text fit to show the owner."""


# ---------------------------------------------------------------- file -> text

_DOCX_PARAGRAPH = re.compile(r"<w:p[ >].*?</w:p>|<w:p/>", re.S)
_DOCX_TEXT = re.compile(r"<w:t(?:\s[^>]*)?>(.*?)</w:t>", re.S)
_DOCX_BREAK = re.compile(r"<w:(?:br|tab)\s*/>")
_XML_TAG = re.compile(r"<[^>]+>")


def docx_to_text(path: pathlib.Path) -> str:
    try:
        with zipfile.ZipFile(path) as archive:
            xml = archive.read("word/document.xml").decode("utf-8", "replace")
    except (zipfile.BadZipFile, KeyError) as error:
        raise ConversionError("That .docx could not be opened.") from error
    lines = []
    for paragraph in _DOCX_PARAGRAPH.findall(xml):
        pieces = _DOCX_TEXT.findall(_DOCX_BREAK.sub(" ", paragraph))
        line = "".join(_XML_TAG.sub("", piece) for piece in pieces)
        lines.append(_unescape(line).strip())
    text = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", text).strip()[:MAX_CHARS]


def pdf_to_text(path: pathlib.Path) -> str:
    binary = shutil.which("pdftotext")
    if not binary:
        raise ConversionError(
            "This runtime cannot read PDFs. Upload a .docx or .md resume, or "
            "paste the text into the resume box."
        )
    completed = subprocess.run(
        [binary, "-layout", "-nopgbrk", str(path), "-"],
        check=False, capture_output=True, text=True, timeout=120,
    )
    if completed.returncode != 0:
        raise ConversionError("That PDF could not be read — try uploading a .docx instead.")
    return re.sub(r"\n{3,}", "\n\n", completed.stdout).strip()[:MAX_CHARS]


def to_markdown(path: pathlib.Path) -> str:
    """Best-effort plain text for an uploaded resume, by extension."""
    suffix = path.suffix.lower()
    if suffix in (".md", ".markdown", ".txt"):
        return path.read_text("utf-8", errors="replace")[:MAX_CHARS]
    if suffix == ".docx":
        return docx_to_text(path)
    if suffix == ".pdf":
        return pdf_to_text(path)
    raise ConversionError(f"{suffix or 'That file'} is not a resume format this can read.")


def _unescape(value: str) -> str:
    return (value.replace("&amp;", "&").replace("&lt;", "<")
            .replace("&gt;", ">").replace("&quot;", '"').replace("&apos;", "'"))


# ---------------------------------------------------------------- text -> PDF

PAGE_WIDTH, PAGE_HEIGHT = 612, 792  # US Letter, in points
MARGIN = 54
BODY_SIZE = 10
LINE_HEIGHT = 13.5
# Helvetica at 10pt averages ~5pt per character; 96 characters fills the
# measure without running into the right margin.
WRAP_AT = 96

_HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
_BULLET = re.compile(r"^\s*[-*+]\s+(.*)$")
_EMPHASIS = re.compile(r"(\*\*|__|\*|_|`)")


def _plain(value: str) -> str:
    """Markdown inline syntax removed — the PDF shows weight, not asterisks."""
    value = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", value)
    return _EMPHASIS.sub("", value).strip()


def _wrap(value: str, width: int) -> list[str]:
    if not value:
        return [""]
    words, lines, current = value.split(), [], ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if len(candidate) <= width:
            current = candidate
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines or [""]


# WinAnsiEncoding is Latin-1 with typographic characters in the 0x80-0x9F
# range that Unicode puts elsewhere. Without this table a bullet or an em dash
# comes out as "?" — which is exactly what a resume must not do.
_WINANSI = {
    0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x2030: 0x89, 0x20AC: 0x80, 0x2122: 0x99, 0x0160: 0x8A, 0x017D: 0x8E,
}
# Everything else outside the encoding degrades to a readable ASCII stand-in
# rather than a placeholder box.
_ASCII_FALLBACK = {0x00A0: " ", 0x2212: "-", 0x2011: "-", 0x00AD: ""}


def _escape_pdf(value: str) -> str:
    out = value.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")
    chars = []
    for char in out:
        code = ord(char)
        if code in _WINANSI:
            chars.append(chr(_WINANSI[code]))
        elif code in _ASCII_FALLBACK:
            chars.append(_ASCII_FALLBACK[code])
        elif code < 256:
            chars.append(char)
        else:
            chars.append("?")
    return "".join(chars)


def _layout(markdown: str) -> list[list[tuple[str, str, float]]]:
    """Markdown to pages of (font, text, size) lines."""
    pages: list[list[tuple[str, str, float]]] = []
    page: list[tuple[str, str, float]] = []
    used = 0.0
    usable = PAGE_HEIGHT - 2 * MARGIN

    def emit(font: str, text: str, size: float, leading: float) -> None:
        nonlocal page, used
        if used + leading > usable:
            pages.append(page)
            page, used = [], 0.0
        page.append((font, text, size))
        used += leading

    for raw in markdown.replace("\r", "").split("\n"):
        line = raw.rstrip()
        heading = _HEADING.match(line)
        if heading:
            level = len(heading.group(1))
            size = max(BODY_SIZE + 1, 18 - 2 * level)
            emit("F2", _escape_pdf(_plain(heading.group(2))), size, size + 6)
            continue
        bullet = _BULLET.match(line)
        if bullet:
            for index, part in enumerate(_wrap(_plain(bullet.group(1)), WRAP_AT - 3)):
                prefix = "•  " if index == 0 else "   "
                emit("F1", _escape_pdf(prefix + part), BODY_SIZE, LINE_HEIGHT)
            continue
        if not line.strip():
            emit("F1", "", BODY_SIZE, LINE_HEIGHT * 0.6)
            continue
        text = _plain(line)
        font = "F2" if line.strip().startswith("**") and line.strip().endswith("**") else "F1"
        for part in _wrap(text, WRAP_AT):
            emit(font, _escape_pdf(part), BODY_SIZE, LINE_HEIGHT)

    if page:
        pages.append(page)
    return pages or [[("F1", "", BODY_SIZE)]]


def markdown_to_pdf(markdown: str) -> bytes:
    """Render resume markdown as a plain, text-selectable PDF."""
    pages = _layout(markdown)
    streams = []
    for lines in pages:
        parts = ["BT", f"1 0 0 1 {MARGIN} {PAGE_HEIGHT - MARGIN} Tm", f"{LINE_HEIGHT} TL"]
        current_font = None
        for font, text, size in lines:
            key = (font, size)
            if key != current_font:
                parts.append(f"/{font} {size:g} Tf")
                current_font = key
            parts.append(f"({text}) Tj" if text else "")
            parts.append("T*")
        parts.append("ET")
        streams.append("\n".join(part for part in parts if part).encode("latin-1", "replace"))

    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    font_regular = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    font_bold = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")
    resources = (
        f"<< /Font << /F1 {font_regular} 0 R /F2 {font_bold} 0 R >> >>".encode("ascii")
    )
    # Two font objects exist; each page adds a content stream and a page
    # object, and the page tree follows them. /Parent has to point at the
    # tree before the tree exists, so its id is computed up front.
    pages_id = len(objects) + 2 * len(streams) + 1

    page_ids = []
    for stream in streams:
        content_id = add(
            b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream"
        )
        page_ids.append(add(
            f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 {PAGE_WIDTH} {PAGE_HEIGHT}] "
            .encode("ascii") + b"/Resources " + resources
            + f" /Contents {content_id} 0 R >>".encode("ascii")
        ))
    kids = " ".join(f"{page_id} 0 R" for page_id in page_ids)
    tree_id = add(
        f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    )
    assert tree_id == pages_id, "page tree object id drifted from the /Parent references"
    catalog_id = add(f"<< /Type /Catalog /Pages {tree_id} 0 R >>".encode("ascii"))

    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_at = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode("ascii")
    out += b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\n"
        f"startxref\n{xref_at}\n%%EOF\n"
    ).encode("ascii")
    return bytes(out)
