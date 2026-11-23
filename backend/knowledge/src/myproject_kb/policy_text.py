"""按制度原文的行和句号切分正文，保留同一句中的限定与例外。"""

import re
from collections.abc import Iterator

HEADING = re.compile(r"^#{1,6}\s+")
CHAPTER = re.compile(r"^第[一二三四五六七八九十百零〇\d]+(?P<kind>[章节条])\s*")
LIST_ITEM = re.compile(
    r"^(?:[-+*]\s+|[\d一二三四五六七八九十]+[.)、．]\s*"
    r"|[（(][一二三四五六七八九十\d]+[）)]\s*)"
)
POLICY_SENTENCE = re.compile(r"[^。！？]+[。！？]?")
PDF_PAGE_LABEL = re.compile(r"[-–—]\s*\d+\s*[-–—]")
CJK_OR_PUNCT = r"[\u3400-\u9fff\u3000-\u303f\uff01-\uff65]"
PDF_SPACING = re.compile(rf"(?<={CJK_OR_PUNCT})[^\S\n]+|[^\S\n]+(?={CJK_OR_PUNCT})")


def policy_sentences(text: str) -> Iterator[str]:
    """去掉句首结构标记，返回可在引用片段里逐字核对的句子。"""
    for line in text.splitlines():
        body = LIST_ITEM.sub("", CHAPTER.sub("", HEADING.sub("", line.strip())))
        for sentence in POLICY_SENTENCE.findall(body):
            yield sentence.strip()


def source_passages(rows: list[dict]) -> Iterator[tuple[str, tuple[int, ...]]]:
    """按原文顺序读取，重接 PDF 软换行及相邻片段，记录每句覆盖的存储段号。

    展示证据始终使用未修改的存储片段。正文重接仅供识别制度，不跨缺失页、
    非连续段号或不同文档。纯文本仍按原有行结构读取。
    """
    pending = ""
    ordinals: list[int] = []
    previous: dict = {}
    for row in rows:
        ordinal = row["ordinal"]
        page = row.get("page")
        previous_page = previous.get("page")
        if pending and (
            page is None
            or previous_page is None
            or page not in (previous_page, previous_page + 1)
            or ordinal != previous["ordinal"] + 1
            or row.get("document_id") != previous.get("document_id")
        ):
            yield pending, tuple(ordinals)
            pending, ordinals = "", []
        previous = row
        if page is None:
            for line in _text_lines(row["text"]):
                yield line, (ordinal,)
            continue
        for line in row["text"].splitlines():
            line = line.strip()
            if not line or PDF_PAGE_LABEL.fullmatch(line):
                continue
            article = CHAPTER.match(line)
            if pending and (article or HEADING.match(line) or LIST_ITEM.match(line)):
                yield pending, tuple(ordinals)
                pending, ordinals = "", []
            if (article and article["kind"] in ("章", "节")) or HEADING.match(line):
                yield line, (ordinal,)
                continue
            for part in POLICY_SENTENCE.findall(line):
                # 汉字附近的空白来自排版，英文单词和数字之间仍保留分隔。
                pending = PDF_SPACING.sub("", f"{pending} {part.strip()}").strip()
                if not ordinals or ordinal != ordinals[-1]:
                    ordinals.append(ordinal)
                if pending.endswith(("。", "！", "？", "：")):
                    yield pending, tuple(ordinals)
                    pending, ordinals = "", []
    if pending:
        yield pending, tuple(ordinals)


def _text_lines(text: str) -> Iterator[str]:
    """保留非 PDF 清单中原有的换行续写格式。"""
    pending = ""
    for line in text.splitlines():
        stripped = line.strip()
        article = CHAPTER.match(stripped)
        if pending:
            if stripped and not (article or HEADING.match(stripped) or LIST_ITEM.match(stripped)):
                yield pending + "\n" + line
                pending = ""
                continue
            yield pending
            pending = ""
        if article and article["kind"] == "条" and line.rstrip().endswith(("进行", "由")):
            pending = line
        else:
            yield line
    if pending:
        yield pending
