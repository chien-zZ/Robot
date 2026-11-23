"""预览本地 Markdown，不启动服务、不上传文件、不写入索引。"""

import argparse
from pathlib import Path

from .markdown import sections
from .parsing import ParseFailure, parse, upload_limit


def main() -> None:
    """传入一个 .md 文件；默认预览前八个非空章节，可按序号查看完整章节。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path, help="UTF-8 编码的 .md 文件")
    parser.add_argument("--section", type=int, metavar="N", help="显示第 N 节原文，从 1 开始")
    args = parser.parse_args()
    if args.file.suffix.lower() != ".md":
        parser.error("请选择 .md 文件")
    try:
        with args.file.open("rb") as source:
            data = source.read(upload_limit(args.file.name) + 1)
        # 与上传入口使用同一解析器，预览成功的文档也应能通过入库解析。
        chunks = parse(args.file.name, data)
        lines = data.decode("utf-8-sig").splitlines()
    except (OSError, ParseFailure) as exc:
        parser.exit(1, f"无法读取或解析：{exc}\n")
    parts = [
        part for part in sections(lines) if any(s.strip() for s in lines[part.start - 1 : part.end])
    ]
    print(f"{args.file.name}：{len(lines)} 行，{len(parts)} 节，{len(chunks)} 个索引片段")
    if args.section is not None and not 1 <= args.section <= len(parts):
        parser.error(f"章节序号必须在 1–{len(parts)} 之间")
    for index, part in enumerate(parts, 1):
        if args.section != index and (args.section is not None or index > 8):
            continue
        print(f"{index}. {' › '.join(part.path) or '正文'}（第 {part.start}–{part.end} 行）")
        if args.section is not None:
            print("\n".join(lines[part.start - 1 : part.end]))


if __name__ == "__main__":
    main()
