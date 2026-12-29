#!/usr/bin/env python3
"""AGENTS.md self-check (§0.2 / 0.3 / 5.4 / 6.1 / 6.2, P07-P09); source checks via check_quality.py."""

from __future__ import annotations

import re
import sys
from pathlib import Path

import check_quality
import delegate

ROOT = Path(__file__).resolve().parents[1]
AGENTS = ROOT / "AGENTS.md"
HANDOFF = ROOT / "handoff.md"

MAX_LINES = 120
MAX_BYTES = 12 * 1024
MAX_RULES = 40
MIN_AUTOMATED = 0.45  # AGENTS.md §0.3 / P05
RULE_RE = re.compile(r"^- (\d+\.\d+) ")
TAG_RE = re.compile(r"\[enforce: ([^\]]+)\]")
CJK_RE = re.compile(r"[㐀-鿿＀-￯　-〿]")
CODE_RE = re.compile(r"`[^`]*`")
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
        elif not line.strip() or line.startswith(("#", "---", "[enforce", "- ")):
            current = None
        elif current:
            rules[current].append(line)
    return rules


def check_rules(lines: list[str]) -> tuple[int, int]:
    rules = {key: value for key, value in parse_rules(lines).items() if not key.startswith("0.")}
    automated = 0
    for rid, body in rules.items():
        tags = TAG_RE.findall("\n".join(body))
        if not tags:
            errors.append(f"rule {rid} has no [enforce: ...] tag (§0.2)")
            continue
        tag = tags[-1].replace(" ", "")
        if not tag or set(tag) - set("STAR+"):
            errors.append(f"rule {rid} has invalid tag {tag!r}")
        if set(tag) & set("ST"):
            automated += 1
    if len(rules) > MAX_RULES:
        errors.append(f"rules {len(rules)} exceed {MAX_RULES}")
    if rules and automated / len(rules) < MIN_AUTOMATED:
        errors.append(f"S+T ratio {automated / len(rules):.1%} below {MIN_AUTOMATED:.0%}")
    return automated, len(rules)


def check_development_models(lines: list[str]) -> None:
    rules = parse_rules(lines)
    expected = "gpt-6.3-astra"
    frontend = "gemini-4-neon-high"
    gate = " ".join(rules.get("0.0", []))
    gate_terms = ("GPT-6.3 Astra", "§7.6", "codex-fingerprint", "FINGERPRINT_GATE=PASS")
    if delegate.MODEL != expected or delegate.FRONTEND_MODEL != frontend or not all(term in gate for term in gate_terms):
        errors.append("missing or incorrect development model gate")
    roles = (
        ("7.4", "Orchestrator", expected, None),
        ("7.5", "Backend Codex", expected, "codex"),
        ("7.6", "Frontend Antigravity", frontend, "agy"),
    )
    for rid, name, model, cli in roles:
        role = name.split()[0].lower()
        effort = ", effort high" if cli else ""
        prefix = f"- {rid} **{name}** (`{model}`{effort})"
        if not rules.get(rid, [""])[0].startswith(prefix):
            errors.append(f"{rid} must require {name} with {model}{effort}")
        if cli:
            config = delegate.ROLES.get(role, {})
            if config.get("binary") != cli or config.get("model") != model or delegate.EFFORT != "high":
                errors.append(f"{role} launcher must use {cli} with {model} and high effort")


def check_text(text: str, lines: list[str]) -> tuple[int, int, bool]:
    for name, actual, limit in (("lines", len(lines), MAX_LINES), ("bytes", len(text.encode("utf-8")), MAX_BYTES)):
        if actual > limit:
            errors.append(f"{name} {actual} exceeds {limit}")
    appendix = re.findall(r"(?m)^\| (P\d\d) \|[^|]*\| (.+?) \|$", text)
    filled = [pid for pid, value in appendix if value.strip() not in ("", "—")]
    if not appendix or len(filled) != len(appendix):
        errors.append(f"appendix A incomplete: {len(filled)}/{len(appendix)}")
    cjk_lines = [n for n, line in enumerate(lines, 1) if CJK_RE.search(CODE_RE.sub("", line))]
    if cjk_lines:
        errors.append(f"Chinese outside backticks on lines {cjk_lines[:8]} (§5.4)")
    return len(filled), len(appendix), not cjk_lines


def check_handoff() -> str:
    if not HANDOFF.exists():
        errors.append("handoff.md missing")
        return "missing"
    records = re.split(r"(?m)^## ", HANDOFF.read_text(encoding="utf-8"))[1:]
    if not records:
        errors.append("handoff.md has no record")
        return "0 record(s)"
    body = records[-1]
    missing = [field for field in RECORD_FIELDS if f"{field}：" not in body]
    if missing:
        errors.append(f"latest handoff record missing: {', '.join(missing)}")
    if len(body.splitlines()) > 40:
        errors.append("latest handoff record exceeds 40 lines")
    return f"{len(records)} record(s), latest {'complete' if not missing else 'fields missing'}"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if not AGENTS.exists():
        print("FAIL: AGENTS.md not found")
        return 1
    text = AGENTS.read_text(encoding="utf-8")
    lines = text.splitlines()
    automated, total = check_rules(lines)
    check_development_models(lines)
    filled, slots, english = check_text(text, lines)
    source_note = check_quality.check(errors)
    handoff_note = check_handoff()
    ratio = automated / total if total else 0.0
    taste = Path.home() / ".codex" / "skills" / "taste" / "SKILL.md"
    print("AGENTS.md self-check")
    print(f"- lines: {len(lines)}/{MAX_LINES}")
    print(f"- bytes: {len(text.encode('utf-8'))}/{MAX_BYTES}")
    print(f"- rules: {total}/{MAX_RULES}")
    print(f"- S+T share: {automated}/{total} = {ratio:.1%} (min {MIN_AUTOMATED:.0%})")
    print(f"- A+R share: {total - automated}/{total} = {1 - ratio:.1%} (max {1 - MIN_AUTOMATED:.0%})")
    print(f"- appendix A: {filled}/{slots} filled")
    print(f"- English-only (§5.4): {'ok' if english else 'FAIL'}")
    print(f"- source (§3.3/3.4/3.6): {source_note}")
    print(f"- handoff: {handoff_note}")
    print(f"- taste skill: {'found' if taste.exists() else 'MISSING'}")
    print(f"- result: {'PASS' if not errors else 'FAIL'}")
    for error in errors:
        print(f"  ! {error}")
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
