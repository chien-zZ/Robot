"""Compare the review sources in an evaluation checkout with this working tree."""

import argparse
import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = (
    "backend/reply.mjs",
    "backend/reply-review.mjs",
    "backend/knowledge-answer.mjs",
    "backend/knowledge-calculation.mjs",
    "backend/knowledge-runtime.mjs",
    "backend/search-review.mjs",
    "backend/web-answer.mjs",
    "backend/web-answer-material.mjs",
    "backend/model-adapter.mjs",
    "backend/web-chat.mjs",
)


def digest(path: Path) -> str:
    # Compare the files Node loads, including uncommitted and untracked sources.
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description="评测前核对知识库、网页摘录和审核相关源码，不比较其他模块。")
    parser.add_argument("candidate", type=Path, help="待评测的源码根目录")
    candidate = parser.parse_args().candidate.resolve()
    if not (candidate / "backend").is_dir():
        parser.error(f"未找到后端源码目录：{candidate / 'backend'}")
    print(f"基准 {ROOT}\n评测 {candidate}")
    differences = 0
    for name in SOURCES:
        try:
            expected = digest(ROOT / name)
            actual = digest(candidate / name)
        except OSError as error:
            print(f"无法读取 {error.filename}，{error.strerror}")
            differences += 1
            continue
        if expected != actual:
            print(f"差异 {name}  基准 {expected[:16]}  评测 {actual[:16]}")
            differences += 1
        else:
            print(f"一致 {name}  {expected[:16]}")
    print(f"核对 {len(SOURCES)} 个文件，{differences} 处差异或缺失")
    return int(differences != 0)


if __name__ == "__main__":
    raise SystemExit(main())
