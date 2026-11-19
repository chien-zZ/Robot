#!/usr/bin/env python3
"""AGENTS.md 自检（对应 §0.2 / 0.3 / 6.1 / 6.3 与 P08-P10）。"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AGENTS = ROOT / "AGENTS.md"
HANDOFF = ROOT / "handoff.md"
BASELINE = ROOT / "quality-baseline.json"

MAX_LINES = 120
MAX_BYTES = 12 * 1024
MAX_RULES = 40
RULE_RE = re.compile(r"^- (\d+\.\d+) ")
TAG_RE = re.compile(r"〔执行：([^〕]+)〕")
RECORD_FIELDS = ["时间", "分支", "基线", "目标", "关键决策", "结果", "改动文件", "证据", "影响", "遗留"]

errors: list[str] = []


def parse_rules(lines: list[str]) -> dict[str, list[str]]:
    rules: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines:
        match = RULE_RE.match(line)
        if match:
            current = match.group(1)
            rules[current] = [line]
        elif not line.strip() or line.startswith(("#", "---", "〔", "- ")):
            current = None
        elif current:
            rules[current].append(line)
    return rules


def main() -> int:
    if not AGENTS.exists():
        print("FAIL: AGENTS.md not found")
        return 1

    text = AGENTS.read_text(encoding="utf-8")
    lines = text.splitlines()
    line_count, byte_count = len(lines), len(text.encode("utf-8"))

    rules = {key: value for key, value in parse_rules(lines).items() if not key.startswith("0.")}
    automated = 0
    for rid, body in rules.items():
        tags = TAG_RE.findall("\n".join(body))
        if not tags:
            errors.append(f"rule {rid} has no 〔执行：…〕 tag (§0.2)")
            continue
        tag = tags[-1].replace(" ", "")
        if not tag or set(tag) - set("STAR+"):
            errors.append(f"rule {rid} has invalid tag {tag!r}")
        if set(tag) & set("ST"):
            automated += 1
    ratio = automated / len(rules) if rules else 0.0

    for name, actual, limit in (("lines", line_count, MAX_LINES), ("bytes", byte_count, MAX_BYTES)):
        if actual > limit:
            errors.append(f"{name} {actual} exceeds {limit}")
    if len(rules) > MAX_RULES:
        errors.append(f"rules {len(rules)} exceed {MAX_RULES}")
    if ratio < 0.60:
        errors.append(f"S+T ratio {ratio:.1%} below 60%")

    appendix = re.findall(r"(?m)^\| (P\d\d) \|[^|]*\|[^|]*\| (.+?) \|$", text)
    filled = [pid for pid, value in appendix if value.strip() not in ("", "—")]
    if len(appendix) != 14 or len(filled) != 14:
        errors.append(f"appendix A incomplete: {len(filled)}/14")

    baseline_note = "no baseline"
    if BASELINE.exists():
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        checked = 0
        for rel, limit in baseline.get("max_file_lines", {}).items():
            path = ROOT / rel
            if not path.exists():
                errors.append(f"baseline target missing: {rel}")
                continue
            actual = len(path.read_text(encoding="utf-8").splitlines())
            checked += 1
            if actual > limit:
                errors.append(f"{rel} grew to {actual} lines (baseline {limit})")
        baseline_note = f"{checked} files within limits"
    else:
        errors.append("quality-baseline.json missing")

    handoff_note = "missing"
    if HANDOFF.exists():
        records = re.split(r"(?m)^## ", HANDOFF.read_text(encoding="utf-8"))[1:]
        handoff_note = f"{len(records)} record(s)"
        if not records:
            errors.append("handoff.md has no record")
        else:
            body = records[-1]
            missing = [field for field in RECORD_FIELDS if f"{field}：" not in body]
            if missing:
                errors.append(f"latest handoff record missing: {', '.join(missing)}")
            if len(body.splitlines()) > 40:
                errors.append("latest handoff record exceeds 40 lines")
            handoff_note += ", latest complete" if not missing else ", fields missing"
    else:
        errors.append("handoff.md missing")

    taste = Path.home() / ".codex" / "skills" / "taste" / "SKILL.md"
    print("AGENTS.md self-check")
    print(f"- lines: {line_count}/{MAX_LINES}")
    print(f"- bytes: {byte_count}/{MAX_BYTES}")
    print(f"- rules: {len(rules)}/{MAX_RULES}")
    print(f"- S+T share: {automated}/{len(rules)} = {ratio:.1%} (min 60%)")
    print(f"- A+R share: {len(rules) - automated}/{len(rules)} = {1 - ratio:.1%} (max 40%)")
    print(f"- appendix A: {len(filled)}/14 filled")
    print(f"- baseline: {baseline_note}")
    print(f"- handoff: {handoff_note}")
    print(f"- taste skill: {'found' if taste.exists() else 'MISSING'}")
    print(f"- result: {'PASS' if not errors else 'FAIL'}")
    for error in errors:
        print(f"  ! {error}")
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
