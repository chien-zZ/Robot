#!/usr/bin/env python3
"""Source checks for AGENTS.md §3.3 / §3.4 / §3.6 against quality-baseline.json (P09).

  python scripts/check_quality.py                   check only
  python scripts/check_quality.py --write-baseline  record current values; refuses any growth
  python scripts/check_quality.py --write-baseline --init  first fill of an empty baseline
"""

from __future__ import annotations

import ast
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "quality-baseline.json"
SOURCE_SUFFIXES = (".mjs", ".js", ".jsx", ".py", ".css")
SOURCE_ROOTS = ("backend/", "frontend/src/", "frontend/build.mjs", "frontend/dev.mjs", "frontend/bundle-options.mjs", "scripts/")
MIGRATION_DIRS = ("backend/console-db/versions/", "backend/knowledge/src/myproject_kb/migrations/versions/")
NOTE = "Worst existing values (AGENTS.md §3.3/§3.4, P09). Written only by scripts/check_quality.py; values may only shrink."

# metric name -> (limit for files without a baseline entry, description)
METRICS = {
    "max_file_lines": (600, "lines in file"),
    "long_lines": (0, "lines over 160 chars"),
    "max_function_lines": (80, "lines in longest Python function"),
    "joined_statements": (0, "Python statements sharing a line"),
}
MAX_LINE_CHARS = 160


def git_lines(*args: str) -> list[str]:
    result = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, check=True)
    return [line for line in result.stdout.decode("utf-8", "replace").split("\0") if line]


def source_files() -> list[str]:
    files = git_lines("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    return sorted(
        rel for rel in set(files)
        if rel.endswith(SOURCE_SUFFIXES) and rel.startswith(SOURCE_ROOTS) and (ROOT / rel).is_file()
    )


def python_metrics(text: str) -> tuple[int, int]:
    """Return (longest function in lines, statements sharing a line with a sibling)."""
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return 0, 0
    longest, joined = 0, 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            longest = max(longest, node.end_lineno - node.lineno + 1)
        for field in ("body", "orelse", "finalbody"):
            body = getattr(node, field, None)
            if isinstance(body, list):
                seen: set[int] = set()
                for statement in body:
                    if isinstance(statement, ast.stmt):
                        joined += statement.lineno in seen
                        seen.add(statement.end_lineno)
    return longest, joined


def measure() -> dict[str, dict[str, int]]:
    """Measure every source file; keep only values above the default limit."""
    values: dict[str, dict[str, int]] = {name: {} for name in METRICS}
    for rel in source_files():
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        found = {
            "max_file_lines": len(lines),
            "long_lines": sum(len(line) > MAX_LINE_CHARS for line in lines),
        }
        if rel.endswith(".py"):
            found["max_function_lines"], found["joined_statements"] = python_metrics(text)
        for name, value in found.items():
            if value > METRICS[name][0]:
                values[name][rel] = value
    return values


def load_baseline() -> dict[str, dict[str, int]]:
    if not BASELINE.exists():
        return {name: {} for name in METRICS}
    data = json.loads(BASELINE.read_text(encoding="utf-8"))
    return {name: dict(data.get(name, {})) for name in METRICS}


def growth(current: dict[str, dict[str, int]], baseline: dict[str, dict[str, int]]) -> list[str]:
    problems = []
    for name, (limit, label) in METRICS.items():
        for rel, value in current[name].items():
            allowed = baseline[name].get(rel, limit)
            if value > allowed:
                problems.append(f"{rel}: {value} {label} (allowed {allowed}, §3.3/§3.4)")
    return problems


def migration_rewrites() -> list[str]:
    """§3.6: migration scripts that exist in HEAD must stay unchanged."""
    tracked = git_lines("ls-tree", "-r", "-z", "--name-only", "HEAD", "--", *MIGRATION_DIRS)
    changed = set(git_lines("diff", "-z", "--name-only", "HEAD", "--", *MIGRATION_DIRS))
    return [f"{rel}: existing migration rewritten (§3.6)" for rel in tracked if rel in changed]


def check(errors: list[str]) -> str:
    """Append problems to errors; return a one-line summary for check_agents.py."""
    current, baseline = measure(), load_baseline()
    problems = growth(current, baseline) + migration_rewrites()
    errors.extend(problems)
    files = len(source_files())
    tracked = sum(len(entries) for entries in baseline.values())
    return f"{files} source files, {tracked} baseline entries, {len(problems)} problem(s)"


def write_baseline(init: bool) -> int:
    current, baseline = measure(), load_baseline()
    if init and any(baseline.values()):
        print("refused: --init only fills an empty baseline")
        return 1
    if not init:
        problems = growth(current, baseline)
        if problems:
            print("refused: baseline may only shrink")
            print("\n".join(f"  ! {problem}" for problem in problems))
            return 1
    data = {"_note": NOTE, **{name: dict(sorted(entries.items())) for name, entries in current.items()}}
    BASELINE.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"baseline written: {sum(len(entries) for entries in current.values())} entries")
    return 0


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    args = sys.argv[1:]
    if "--write-baseline" in args:
        return write_baseline("--init" in args)
    errors: list[str] = []
    print(check(errors))
    for error in errors:
        print(f"  ! {error}")
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
