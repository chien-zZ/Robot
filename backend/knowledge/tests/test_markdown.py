"""用合成文档验证章节划分，不把桌面书籍作为测试依赖。"""

from myproject_kb.markdown import sections
from myproject_kb.markdown_preview import main
from myproject_kb.parsing import MARKDOWN_MAX_BYTES, parse


def test_markdown_boundaries_preserve_source_locations():
    """短章节也不得混排，带 BOM 或 Windows 换行不影响原文位置。"""
    source = "前言\r\n# 制度\r\n## 申请 ###\r\n先登记。\r\n## 归档\r\n保存回执。"
    parts = list(sections(source.splitlines()))
    assert [part.path for part in parts] == [(), ("制度",), ("制度", "申请"), ("制度", "归档")]
    chunks = parse("制度.md", source.encode("utf-8-sig"))
    assert [(chunk.line_start, chunk.line_end) for chunk in chunks] == [
        (1, 1),
        (2, 2),
        (3, 4),
        (5, 6),
    ]
    assert chunks[-1].text == "## 归档\n保存回执。"


def test_fence_length_and_marker_protect_code_headings():
    """较短围栏或另一种围栏符号均不能结束代码块。"""
    lines = ["# 示例", "````python", "# 注释", "```", "~~~", "## 仍是代码", "````", "# 后记"]
    assert [(part.path, part.start, part.end) for part in sections(lines)] == [
        (("示例",), 1, 7),
        (("后记",), 8, 8),
    ]


def test_long_heading_preserves_spacing_and_only_trims_closing_hashes():
    """长标题的连续空白应保留，只有独立的尾部井号是标题标记。"""
    title = "开头" + " " * 50_000 + "结尾"
    parts = list(sections([f"# {title}###", "# 编号### ###", "# ###"]))
    assert [part.path for part in parts] == [(title + "###",), ("编号###",), ("（无标题）",)]


def test_preview_reads_entire_markdown_at_byte_limit(tmp_path, monkeypatch, capsys):
    """本地预览完整读取达到字节上限的书籍，按真实行号定位末章。"""
    path = tmp_path / "book.MD"
    prefix = "# 前言\n".encode() + ("甲乙丙丁" * 200 + "\n").encode() * 1_600
    suffix = "\n## 后记\n末章正文。".encode()
    path.write_bytes(prefix + b"x" * (MARKDOWN_MAX_BYTES - len(prefix) - len(suffix)) + suffix)
    monkeypatch.setattr("sys.argv", ["markdown_preview", str(path), "--section", "2"])
    main()
    output = capsys.readouterr().out
    assert "1604 行，2 节" in output
    assert "前言 › 后记（第 1603–1604 行）\n## 后记\n末章正文。" in output
