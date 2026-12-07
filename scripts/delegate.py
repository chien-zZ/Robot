"""Delegate Robot work from the orchestrator to Codex (backend) or Antigravity (frontend).

AGENTS.md §7.4-7.6: each role has a fixed CLI, model and write scope.
Exit codes: 3 = write outside scope, 5 = host checks still failing after fix rounds.
Every run saves its own diff as tmp/delegate/<stamp>-<role>.patch (undo: git apply -R <patch>)
and records the subagent session id so --resume continues that exact session.
"""

import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
LOG_DIR = ROOT / "tmp" / "delegate"
SESSION_DIR = LOG_DIR / "sessions"
SMOKE_REPLY = "ROBOT_{}_READY"

BACKEND_SCOPE = (
    "backend/", "docs/", "README.md", "start.sh", "local-dev.mjs", "compose.wechat.yaml",
    "scripts/setup_", "scripts/console_runtime.sh", "scripts/prepare_console.sh", "tmp/",
)
ROLES = {
    "backend": {
        "binary": "codex",
        "model": "gpt-6.2-sol",
        "scope": BACKEND_SCOPE,
        "cwd": ROOT,
        "duty": "You are the backend developer. Implement and verify backend, runtime script and docs changes.",
    },
    "frontend": {
        "binary": "agy",
        "model": "gemini-4-neon-high",
        "scope": ("frontend/", "tmp/"),
        "cwd": ROOT / "frontend",
        "duty": "You are the frontend developer. You own UI design, implementation and browser verification.",
    },
}

EFFORT = "high"
FIX_ROUNDS = 2
TAIL_LINES = 40

# AGENTS.md §4.5 checks, re-run on the host so acceptance never rests on a subagent's own claim.
# Backend also needs this because a venv python.exe cannot load _ctypes inside the Codex Windows
# sandbox (openai/codex#62976). Entries: (role, name, changed-path prefix, cwd, commands).
HOST_CHECKS = (
    ("backend", "backend pytest", "backend/", ROOT / "backend",
     [[str(ROOT / ".venv/Scripts/python.exe"), "-m", "pytest"]]),
    ("backend", "knowledge pytest", "backend/knowledge/", ROOT / "backend/knowledge",
     [["uv", "run", "--locked", "--extra", "dev", "pytest"]]),
    ("frontend", "frontend build+test", "frontend/", ROOT / "frontend",
     [["npm", "run", "build"], ["npm", "test"]]),
)


def find_binary(name):
    binary = shutil.which(name)
    if not binary and name == "agy" and os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        candidate = Path(os.environ["LOCALAPPDATA"]) / "agy/bin/agy.exe"
        if candidate.is_file():
            binary = str(candidate)
    return binary


def git(*args, env=None):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, check=True, env=env).stdout


def dirty_files():
    entries = git("status", "--porcelain=v1", "-z", "-uall").decode("utf-8", "replace").split("\0")
    paths = []
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if len(entry) < 4:
            continue
        paths.append(entry[3:])
        if entry[0] in "RC":
            index += 1
    return paths


def snapshot():
    result = {}
    for rel in dirty_files():
        path = ROOT / rel
        result[rel] = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
    return result


def changed_paths(before, after):
    return sorted(rel for rel in set(before) | set(after) if before.get(rel, "clean") != after.get(rel, "clean"))


def tree_snapshot():
    """Write the whole working tree (minus ignored files) as a git tree without touching the real index."""
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "GIT_INDEX_FILE": str(LOG_DIR / ".snapshot-index")}
    git("read-tree", "HEAD", env=env)
    git("add", "-A", "--", ".", env=env)
    return git("write-tree", env=env).decode().strip()


def save_patch(before_tree, stamp, role):
    patch = git("diff", "--binary", before_tree, tree_snapshot())
    if not patch:
        return None
    path = LOG_DIR / f"{stamp}-{role}.patch"
    path.write_bytes(patch)
    return path


def build_prompt(role, task, plan):
    config = ROLES[role]
    prompt = (
        f"{config['duty']} The orchestrator will accept your work by re-running checks.\n"
        f"Write only inside: {', '.join(config['scope'])}. Preserve existing uncommitted edits.\n"
        "Do not edit handoff.md or _bmad-output/; report completed plan items and screenshot paths instead.\n"
        "Communicate with the orchestrator in English only. Never run git commit, push, reset or branch switches.\n"
        "Finish with: changed paths, verification commands with exit codes, evidence paths, open issues.\n"
        "If a decision blocks you, stop and list it under the heading QUESTIONS FOR ORCHESTRATOR; "
        "the orchestrator answers by resuming this session.\n"
        "After you finish, the orchestrator re-runs the 4.5 checks on the host and resumes you on failure.\n"
    )
    if role == "backend" and os.name == "nt":
        prompt += ("Run focused Node tests directly. Leave the full pytest suite and Python-spawned Node processes "
                   "to the host verification below. Windows sandbox startup may display application-error dialogs.\n")
    if role == "frontend":
        prompt = f"Repository instructions:\n{(ROOT / 'AGENTS.md').read_text(encoding='utf-8')}\n\n{prompt}"
    if plan:
        prompt += "Provide a plan only. Leave all files unchanged.\n"
    return f"{prompt}Task:\n{task}"


def build_command(role, binary, read_only, interactive, log_file, session=None):
    model = ROLES[role]["model"]
    if role == "backend":
        sandbox = "read-only" if read_only else "workspace-write"
        command = [binary, "exec", *(["resume", session] if session else [])]
        command += ["-m", model, "-c", f'model_reasoning_effort="{EFFORT}"']
        command += ["-c", 'approval_policy="never"', "-c", f'sandbox_mode="{sandbox}"', "-o", str(log_file.with_suffix(".md"))]
        return [*command, "-"]  # npm codex.cmd truncates multi-line arguments; the prompt goes on stdin
    mode = "plan" if read_only else "accept-edits" if interactive else "auto"
    command = [binary, "--model", model, "--effort", EFFORT, "--mode", mode]
    command += ["--conversation", session] if session else []
    command += ["--prompt-interactive"] if interactive else ["--output-format", "json", "--print-timeout", "0", "--print"]
    return command  # the prompt is appended as the last argument


def run_logged(command, cwd, log_file, prompt, role):
    """Run a subagent turn; return (exit code, session id)."""
    stdin_text = prompt if role == "backend" else None
    argv = command if stdin_text else [*command, prompt]
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    with log_file.open("w", encoding="utf-8") as log:
        log.write(f"$ {' '.join(command)} <prompt>\n")
        process = subprocess.Popen(
            argv, cwd=cwd, stdin=subprocess.PIPE if stdin_text else subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
        )
        if stdin_text:
            process.stdin.write(stdin_text)
            process.stdin.close()
        output = []
        for line in process.stdout:
            output.append(line)
            log.write(line)
            if role == "backend":
                sys.stdout.write(line)
        code = process.wait()
        log.write(f"\n[exit code {code}]\n")
    return code, read_session(role, "".join(output))


def read_session(role, output):
    if role == "backend":
        match = re.search(r"(?m)^session id: ([0-9a-f-]{36})", output)
        return match.group(1) if match else None
    for line in reversed(output.splitlines()):
        if line.startswith("{"):
            try:
                data = json.loads(line)
            except ValueError:
                continue
            print(data.get("response", ""))
            return data.get("conversation_id")
    print(output)
    return None


def remember_session(role, session):
    if session:
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        (SESSION_DIR / f"{role}.last").write_text(session, encoding="utf-8")
        print(f"[session {role}] {session}")


def last_session(role):
    path = SESSION_DIR / f"{role}.last"
    return path.read_text(encoding="utf-8").strip() if path.exists() else None


def smoke(role, binary, log_file):
    reply = SMOKE_REPLY.format(role.upper())
    prompt = f"Reply with exactly {reply}. Do not use tools or access files."
    command = build_command(role, binary, True, False, log_file)
    if role == "backend":
        command[2:2] = ["--skip-git-repo-check", "--ephemeral"]
    with tempfile.TemporaryDirectory(prefix="robot-probe-", ignore_cleanup_errors=True) as directory:
        code, _ = run_logged(command, directory, log_file, prompt, role)
    found = reply in log_file.read_text(encoding="utf-8")
    print(f"[smoke {role}] exit={code} reply={'ok' if found else 'missing'} log={log_file.relative_to(ROOT)}")
    return code if not found and code else (0 if found else 4)


def host_verify(role, changed, stamp):
    """Run the §4.5 checks this role's changed paths need; return failure summaries."""
    failures = []
    for check_role, name, prefix, cwd, commands in HOST_CHECKS:
        if check_role != role or not any(rel.startswith(prefix) for rel in changed):
            continue
        log_file = LOG_DIR / f"{stamp}-host-{name.split()[0]}.log"
        output, code = "", 0
        for command in commands:
            argv = [shutil.which(command[0]) or command[0], *command[1:]]
            result = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
            output += f"$ (cd {cwd.relative_to(ROOT)}) {' '.join(command)}\n{result.stdout}{result.stderr}\n"
            code = result.returncode
            if code:
                break
        log_file.write_text(f"{output}[exit code {code}]\n", encoding="utf-8")
        print(f"[host {name}] exit={code} log={log_file.relative_to(ROOT)}")
        if code:
            tail = "\n".join(output.strip().splitlines()[-TAIL_LINES:])
            failures.append(f"## {name} (exit {code}, cwd {cwd.relative_to(ROOT)})\n{tail}")
    return failures


def verify_and_fix(role, binary, changed, before, session):
    """Re-run checks on the host; resume the same session with the failures up to FIX_ROUNDS times."""
    for round_no in range(FIX_ROUNDS + 1):
        stamp = f"{datetime.now():%Y%m%d-%H%M%S}"
        failures = host_verify(role, changed, stamp)
        if not failures:
            print(f"[host verify] passed after {round_no} fix round(s)")
            return changed, 0
        if round_no == FIX_ROUNDS or not session:
            print(f"[host verify] still failing after {round_no} fix round(s); orchestrator must review")
            return changed, 5
        answer = "Host verification failed. Fix the cause; do not weaken tests to pass.\n\n" + "\n\n".join(failures)
        prompt = f"Orchestrator answer:\n{answer}\nContinue the task. Reply in English."
        log_file = LOG_DIR / f"{stamp}-{role}-fix{round_no + 1}.log"
        command = build_command(role, binary, False, False, log_file, session)
        run_logged(command, ROLES[role]["cwd"], log_file, prompt, role)
        changed = changed_paths(before, snapshot())
    return changed, 5


def report_scope(role, plan, changed, code):
    scope = ROLES[role]["scope"]
    outside = [rel for rel in changed if plan or not rel.startswith(scope)]
    print(f"[delegate {role}] exit={code} changed={len(changed)} outside-scope={len(outside)}")
    for rel in changed:
        print(f"  {'OUTSIDE ' if rel in outside else ''}{rel}")
    return 3 if outside else code


def run_task(args, binary, stamp):
    log_file = LOG_DIR / f"{stamp}-{args.role}.log"
    session = (args.session or last_session(args.role)) if args.resume else None
    if args.resume and not session:
        sys.exit("no recorded session to resume; pass --session <id>")
    if args.resume:
        prompt = f"Orchestrator answer:\n{args.task}\nContinue the task. Reply in English."
    else:
        prompt = build_prompt(args.role, args.task, args.plan)
    command = build_command(args.role, binary, args.plan, args.interactive, log_file, session)
    cwd = ROLES[args.role]["cwd"]
    before, before_tree = snapshot(), tree_snapshot()
    if args.interactive:
        if not (sys.stdin.isatty() and sys.stdout.isatty()):
            sys.exit("--interactive needs a terminal. Run it in a terminal tab.")
        code = subprocess.run([*command, prompt], cwd=cwd).returncode
    else:
        code, found = run_logged(command, cwd, log_file, prompt, args.role)
        session = found or session
        remember_session(args.role, session)
    changed = changed_paths(before, snapshot())
    if not args.plan and code == 0:
        changed, code = verify_and_fix(args.role, binary, changed, before, session)
    patch = save_patch(before_tree, stamp, args.role)
    if patch:
        print(f"[patch] {patch.relative_to(ROOT)} (undo: git apply -R {patch.relative_to(ROOT).as_posix()})")
    return report_scope(args.role, args.plan, changed, code)


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("role", choices=sorted(ROLES))
    parser.add_argument("task", nargs="?", help="what to change and the user goal; pass user design requirements verbatim")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--plan", action="store_true", help="read-only planning run")
    modes.add_argument("--smoke", action="store_true", help="one model turn in an empty temporary directory")
    modes.add_argument("--resume", action="store_true", help="continue this role's last recorded session; task is the answer")
    parser.add_argument("--session", help="with --resume: continue this session id instead of the last recorded one")
    parser.add_argument("--interactive", action="store_true", help="frontend only: interactive session in a terminal")
    args = parser.parse_args()
    if args.smoke == bool(args.task and args.task.strip()):
        parser.error("provide a task or --smoke")
    if args.interactive and (args.role != "frontend" or args.smoke):
        parser.error("--interactive applies to frontend tasks only")
    if args.session and not args.resume:
        parser.error("--session needs --resume")
    binary = find_binary(ROLES[args.role]["binary"])
    if not binary:
        parser.exit(127, f"{ROLES[args.role]['binary']} CLI was not found. Report this instead of doing the work.\n")
    stamp = f"{datetime.now():%Y%m%d-%H%M%S}"
    if args.smoke:
        return smoke(args.role, binary, LOG_DIR / f"{stamp}-{args.role}.log")
    return run_task(args, binary, stamp)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
