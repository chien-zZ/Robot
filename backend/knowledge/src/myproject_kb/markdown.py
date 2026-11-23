"""识别 Markdown 的 ATX 标题，按原文行号组织章节。"""

import re
from collections.abc import Iterator
from dataclasses import dataclass

_HEADING = re.compile(r"^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)")
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")


@dataclass(frozen=True)
class Section:
    """标题路径与闭区间行号；空路径表示首个标题前的正文。"""

    path: tuple[str, ...]
    start: int
    end: int


def sections(lines: list[str]) -> Iterator[Section]:
    """按标题划分连续区间；代码围栏内的 # 是示例内容，不能当成章节。"""
    stack: list[tuple[int, str]] = []
    fence = ""
    start = 1
    for number, line in enumerate(lines, 1):
        marker = _FENCE.fullmatch(line)
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = ""
            continue
        if marker and not (marker[1][0] == "`" and "`" in marker[2]):
            fence = marker[1]
            continue
        heading = _HEADING.fullmatch(line)
        if not heading:
            continue
        if number > start:
            yield Section(tuple(title for _, title in stack), start, number - 1)
        level = len(heading[1])
        # 从末尾识别闭合井号，长标题的连续空白只扫描一次。
        title = (heading[2] or "").rstrip(" \t")
        without_hashes = title.rstrip("#")
        if not without_hashes or without_hashes.endswith((" ", "\t")):
            title = without_hashes
        while stack and stack[-1][0] >= level:
            stack.pop()
        stack.append((level, title.strip() or "（无标题）"))
        start = number
    if start <= len(lines):
        yield Section(tuple(title for _, title in stack), start, len(lines))
