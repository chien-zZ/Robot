"""Delegate the UI part of a Robot task to the locally installed Antigravity CLI."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def find_binary():
    binary = shutil.which("agy")
    if not binary and os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        candidate = Path(os.environ["LOCALAPPDATA"]) / "agy/bin/agy.exe"
        if candidate.is_file():
            binary = str(candidate)
    return binary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", nargs="?", help="UI goal, user requirements and affected files")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--plan", action="store_true", help="start an interactive read-only planning session")
    modes.add_argument("--smoke", action="store_true", help="test one interactive model turn in an empty temporary directory")
    args = parser.parse_args()
    if args.smoke == bool(args.task and args.task.strip()):
        parser.error("provide a task or --smoke")

    binary = find_binary()
    if not binary:
        parser.exit(127, "Antigravity CLI (agy) was not found. Check the local installation.\n")

    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        parser.exit(2, "Antigravity needs an interactive terminal. Run this command in a terminal or PTY.\n")

    mode = "plan" if args.plan or args.smoke else "accept-edits"
    command = [binary, "--mode", mode, "--prompt-interactive"]

    if args.smoke:
        prompt = "Reply with exactly ROBOT_UI_READY. Do not use tools or access files."
        command.append(prompt)
        with tempfile.TemporaryDirectory(prefix="robot-ui-probe-", ignore_cleanup_errors=True) as directory:
            return subprocess.run(command, cwd=directory).returncode

    rules = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
    prompt = (
        f"Repository instructions:\n{rules}\n\n"
        "You implement the delegated frontend portion. "
        f"Your frontend workspace is {ROOT / 'frontend'}. Use native file tools for reading and editing. "
        "Respect existing edits and handle UI implementation directly. "
        "Report changed paths, tests and backend needs.\n"
        f"Task:\n{args.task}"
    )
    if args.plan:
        prompt += "\nProvide a plan only. Leave all files unchanged."

    return subprocess.run(
        [*command, prompt],
        cwd=ROOT / "frontend",
    ).returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as error:
        sys.exit(str(error))
