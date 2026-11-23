import io
import json
import re
import subprocess
import sys
import zipfile
from dataclasses import dataclass
from pathlib import Path
from xml.etree.ElementTree import ParseError

from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException

from .markdown import sections

MAX_BYTES = 2 * 1024 * 1024
MAX_TEXT = 200_000
MAX_PAGES = 50
MAX_LINES = 10_000
MAX_CHUNKS = 512
MARKDOWN_MAX_BYTES = 4 * 1024 * 1024
MARKDOWN_MAX_TEXT = 4_000_000
MARKDOWN_MAX_LINES = 50_000
MARKDOWN_MAX_CHUNKS = 8_192
CHUNK_SIZE = 800
WORD_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
SUPPORTED = {".txt", ".md", ".docx", ".pdf"}
# 正文允许制表符和常见换行符，拒绝包含 NUL 等控制字符的二进制内容。
MARKDOWN_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")


class ParseFailure(ValueError):
    pass


@dataclass(frozen=True)
class Chunk:
    text: str
    page: int | None = None
    line_start: int | None = None
    line_end: int | None = None
    section_path: tuple[str, ...] = ()


def upload_limit(filename: str) -> int:
    """上传、替换和本地预览均按文件扩展名限制读取字节数。"""
    return MARKDOWN_MAX_BYTES if Path(filename).suffix.lower() == ".md" else MAX_BYTES


def markdown_text(data: bytes) -> str:
    """在按行和按章处理前检查 Markdown 正文，返回稳定的校验错误。"""
    if len(data) > MARKDOWN_MAX_BYTES:
        raise ParseFailure("Request body too large")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ParseFailure("Invalid Markdown UTF-8") from exc
    if MARKDOWN_CONTROL.search(text):
        raise ParseFailure("Invalid Markdown text")
    if len(text) > MARKDOWN_MAX_TEXT:
        raise ParseFailure("Markdown text is too long")
    return text


def docx_text(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 256:
            raise ParseFailure("Too many DOCX entries")
        matches = [entry for entry in entries if entry.filename == "word/document.xml"]
        if len(matches) != 1 or matches[0].file_size > MAX_BYTES:
            raise ParseFailure("Invalid DOCX document part")
        with archive.open(matches[0]) as part:
            xml = part.read(MAX_BYTES + 1)
        if len(xml) > MAX_BYTES:
            raise ParseFailure("DOCX document part is too large")
    root = ElementTree.fromstring(xml, forbid_dtd=True)
    if root.tag != WORD_NS + "document":
        raise ParseFailure("Invalid DOCX document root")
    paragraphs = []
    text_size = 0
    for paragraph in root.iter(WORD_NS + "p"):
        parts = []
        for node in paragraph.iter():
            if node is paragraph:
                continue
            if node.tag == WORD_NS + "p":
                raise ParseFailure("Nested DOCX paragraphs are unsupported")
            if node.tag == WORD_NS + "t":
                parts.append(node.text or "")
        text_size += 1 + sum(map(len, parts))
        if text_size > MAX_TEXT or len(paragraphs) >= MAX_LINES:
            raise ParseFailure("DOCX exceeds extracted text limits")
        paragraphs.append("".join(parts))
    return "\n".join(paragraphs)


def pdf_pages(data: bytes) -> list[str]:
    # Isolate parser latency and suppress library diagnostics containing source material.
    result = subprocess.run(
        [sys.executable, "-B", "-m", "myproject_kb.pdf_worker"],
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=5,
        check=True,
    )
    return json.loads(result.stdout)


def extract_other(suffix: str, data: bytes) -> list[str]:
    """保留纯文本、DOCX 和 PDF 的原有大小限制和错误语义。"""
    if not data or len(data) > MAX_BYTES or suffix not in SUPPORTED:
        raise ParseFailure("Empty, oversized or unsupported document")
    try:
        if suffix == ".pdf":
            sources = pdf_pages(data)
        else:
            sources = [docx_text(data) if suffix == ".docx" else data.decode("utf-8-sig")]
    except (
        OSError,
        ValueError,
        RuntimeError,
        NotImplementedError,
        ParseError,
        DefusedXmlException,
        zipfile.BadZipFile,
        subprocess.SubprocessError,
    ) as exc:
        raise ParseFailure("Document could not be parsed within configured limits") from exc

    if sum(map(len, sources)) > MAX_TEXT or any("\x00" in source for source in sources):
        raise ParseFailure("Invalid or oversized extracted text")
    return sources


def parse(filename: str, data: bytes) -> list[Chunk]:
    """从受大小限制的文档中提取可引用片段；Markdown 片段不能跨章节。"""
    suffix = Path(filename).suffix.lower()
    is_markdown = suffix == ".md"
    sources = [markdown_text(data)] if is_markdown else extract_other(suffix, data)
    max_lines = MARKDOWN_MAX_LINES if is_markdown else MAX_LINES
    max_chunks = MARKDOWN_MAX_CHUNKS if is_markdown else MAX_CHUNKS
    chunks = []
    line_count = 0
    for page, source in enumerate(sources, 1):
        lines = source.splitlines()
        line_count += len(lines)
        if line_count > max_lines:
            raise ParseFailure(
                "Too many Markdown source lines" if is_markdown else "Too many source lines"
            )
        # 新章节独立成片；长章节继续沿用原有长度限制，不改变引用行号。
        # 路径会随每个片段返回。异常长的 OCR 标题只截短路径显示，原文仍完整保留。
        boundaries = (
            {
                section.start: tuple(
                    title if len(title) <= 120 else title[:119] + "…" for title in section.path
                )
                for section in sections(lines)
            }
            if is_markdown
            else {}
        )
        fragments = []
        for number, line in enumerate(lines, 1):
            cleaned = line.strip()
            for offset in range(0, len(cleaned), CHUNK_SIZE):
                fragments.append((number, cleaned[offset : offset + CHUNK_SIZE]))
        pending = ""
        start = end = 0
        section_path: tuple[str, ...] = ()
        for number, fragment in fragments:
            if pending and (number in boundaries or len(pending) + len(fragment) + 1 > CHUNK_SIZE):
                chunks.append(location(pending, suffix, page, start, end, section_path))
                pending = ""
            section_path = boundaries.get(number, section_path)
            if not pending:
                start = number
            pending = f"{pending}\n{fragment}" if pending else fragment
            end = number
        if pending:
            chunks.append(location(pending, suffix, page, start, end, section_path))
        if len(chunks) > max_chunks:
            raise ParseFailure(
                "Too many Markdown indexed chunks" if is_markdown else "Too many indexed chunks"
            )
    if not chunks:
        raise ParseFailure("Document contains no indexable text")
    return chunks


def location(
    text: str, suffix: str, page: int, start: int, end: int, section_path: tuple[str, ...]
) -> Chunk:
    if suffix == ".pdf":
        return Chunk(text, page=page)
    return Chunk(text, line_start=start, line_end=end, section_path=section_path)
