"""Delegate backend and frontend work to Codex.

AGENTS.md §7.4-7.6: each role has a fixed CLI, model and write scope.
Exit codes: 3 = write outside scope, 4 = model or reply check failed, 5 = checks still failing, 6 = host prerequisite failure.
Every run saves its own diff as tmp/delegate/<stamp>-<role>.patch (undo: git apply -R <patch>)
and records the subagent session id so --resume continues that exact session.
"""

import argparse
from datetime import datetime
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

if __package__:
    from . import check_delegate_host as host
else:
    import check_delegate_host as host


ROOT = Path(__file__).resolve().parents[1]
LOG_DIR = ROOT / "tmp" / "delegate"
SESSION_DIR = LOG_DIR / "sessions"
MODEL = "gpt-6.3-astra"
SESSION_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
FINGERPRINT_SKILL = Path.home() / ".codex/skills/codex-fingerprint"
SMOKE_REPLY = "ROBOT_{}_READY"

BACKEND_SCOPE = (
    "backend/", "docs/", "README.md", "start.sh", "local-dev.mjs", ".gitignore",
    "scripts/setup_", "scripts/console_runtime.sh", "scripts/prepare_console.sh", "tmp/",
)
ROLES = {
    "backend": {
        "binary": "codex",
        "model": MODEL,
        "scope": BACKEND_SCOPE,
        "cwd": ROOT,
        "duty": "You are the backend developer. Implement and verify backend, runtime script and docs changes.",
    },
    "frontend": {
        "binary": "codex",
        "model": MODEL,
        "scope": ("frontend/", "tmp/"),
        "cwd": ROOT / "frontend",
        "duty": "You are the frontend developer. You own UI design, implementation and browser verification.",
    },
}

EFFORT = "high"
FIX_ROUNDS = 2
TAIL_LINES = 40

# AGENTS.md §4.5 checks, re-run on the host so acceptance never rests on a subagent's own claim.
# Entries: (role, name, changed-path prefix, cwd, commands).
HOST_CHECKS = (
    ("backend", "backend pytest", "backend/", ROOT / "backend",
     [[str(ROOT / ".venv/Scripts/python.exe"), "-m", "pytest"]]),
    ("backend", "knowledge pytest", "backend/knowledge/", ROOT / "backend/knowledge",
     [["uv", "run", "--locked", "--extra", "dev", "pytest"]]),
    ("frontend", "frontend build+test", "frontend/", ROOT / "frontend",
     [["npm", "run", "build"], ["npm", "test"]]),
)


def find_binary(name):
    if os.name == "nt":
        return shutil.which(f"{name}.exe") or shutil.which(name)
    return shutil.which(name)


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
        prompt += ("Leave pytest, Docker and Python-spawned Node processes to the host. "
                   "Avoid workspace virtual environment launchers on Windows.\n")
    if plan:
        prompt += "Provide a plan only. Leave all files unchanged.\n"
    return f"{prompt}Task:\n{task}"


def build_command(role, binary, read_only, log_file, session=None):
    cli, model = "codex", MODEL
    if (ROLES[role]["binary"], ROLES[role]["model"], EFFORT) != (cli, model, "high"):
        raise ValueError(f"{role} requires {cli} with {model} and high effort")
    if session is not None and not SESSION_ID.fullmatch(session):
        raise ValueError("A session UUID is required")
    if Path(binary).name.lower() not in {"codex", "codex.exe", "codex.cmd"}:
        raise ValueError("Both roles require Codex")
    sandbox = "read-only" if read_only else "workspace-write"
    command = [binary, "exec"]
    if session:
        command.extend(["resume", session])
    command.extend(["-m", MODEL, "--effort", EFFORT])
    command.extend(["-c", 'approval_policy="never"', "-c", f'sandbox_mode="{sandbox}"'])
    return [*command, "-o", str(log_file.with_suffix(".md")), "-"]


def host_fingerprint():
    """Run a fresh check on the signed-in host before this one child launch."""
    try:
        (FINGERPRINT_SKILL / "SKILL.md").read_text(encoding="utf-8")
        script = (FINGERPRINT_SKILL / "scripts/run.mjs").as_posix().replace("'", "''")
        command = f"node '{script}' --gate \"$env:TEMP/codex-fingerprint\"\nexit $LASTEXITCODE"
        result = subprocess.run(
            ["pwsh", "-NoProfile", "-NonInteractive", "-Command", command],
            cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=240,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"[EXECUTION BLOCKED] Host fingerprint unavailable: {exc}", file=sys.stderr)
        return None
    print(result.stdout, end="", flush=True)
    if result.returncode != 0 or result.stdout.splitlines()[-1:] != ["FINGERPRINT_GATE=PASS"]:
        print(f"[EXECUTION BLOCKED] Host fingerprint exit={result.returncode}: {result.stderr[-500:]}", file=sys.stderr)
        return None
    return (
        "The user requires the signed-in host to perform this delegation's fresh codex-fingerprint check "
        "before starting the isolated child. Verify the attached output for this turn before any project work. "
        "Require exit 0 and exact final line FINGERPRINT_GATE=PASS. Stop on doubt or failure. "
        "Do not run a duplicate check inside the sandbox. A model switch requires a new host check. "
        "This result measures fresh Codex CLI sample similarity only. It does not identify the current chat model.\n"
        f"Host gate exit={result.returncode}\n{result.stdout}\n"
    )


def run_logged(command, cwd, log_file, prompt, role):
    """Require a fresh host check before each launch or any automatic repair."""
    receipt = host_fingerprint()
    if receipt is None:
        return 4, None
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    resumed = command[3] if command[1:3] == ["exec", "resume"] else None
    with log_file.open("w", encoding="utf-8") as log:
        log.write(f"$ {' '.join(command)} <prompt>\n")
        process = subprocess.Popen(
            command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
        )
        process.stdin.write(receipt + prompt)
        process.stdin.close()
        models = []
        efforts = []
        valid = False
        session = None
        header = True
        for line in process.stdout:
            log.write(line)
            sys.stdout.write(line)
            if header:
                if line.startswith("model:"):
                    models.append(line.partition(":")[2].strip())
                if line.startswith("reasoning effort:"):
                    efforts.append(line.partition(":")[2].strip())
                if line.startswith("session id:"):
                    session = line.partition(":")[2].strip()
                if line.strip() == "user":
                    header = False
                    valid = models == [MODEL] and efforts == [EFFORT]
                    if "--ephemeral" not in command:
                        valid = valid and bool(SESSION_ID.fullmatch(session or "")) and (not resumed or session == resumed)
                    if not valid:
                        process.terminate()
        code = process.wait()
        answer = log_file.with_suffix(".md")
        if not header and not valid:
            code = 4
        if not code:
            result = answer.read_text(encoding="utf-8").strip() if answer.is_file() else ""
            if header or not result or "[EXECUTION BLOCKED]" in result:
                print(f"[delegate {role}] Codex model or completion check failed", file=sys.stderr)
                code = 4
        log.write(f"\n[exit code {code}]\n")
    return code, None if code else session


def remember_session(role, session):
    if session:
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        path = session_path(role)
        with path.with_suffix(".history").open("a", encoding="utf-8") as history:
            history.write(session + "\n")
        path.write_text(session, encoding="utf-8")
        print(f"[session {role}] {session}")


def session_path(role):
    prefix = "frontend-codex" if role == "frontend" else role
    return SESSION_DIR / f"{prefix}-{MODEL}.last"


def last_session(role):
    path = session_path(role)
    return path.read_text(encoding="utf-8").strip() if path.exists() else None


def smoke(role, binary, log_file):
    reply = SMOKE_REPLY.format(role.upper())
    prompt = f"After checking the host result reply with exactly {reply}. Do not use tools or access files."
    command = build_command(role, binary, True, log_file)
    command[2:2] = ["--skip-git-repo-check", "--ephemeral"]

    with tempfile.TemporaryDirectory(prefix="robot-probe-", ignore_cleanup_errors=True) as directory:
        code, _ = run_logged(command, directory, log_file, prompt, role)
    found = not code and log_file.with_suffix(".md").read_text(encoding="utf-8").strip() == reply
    print(f"[smoke {role}] exit={code} reply={'ok' if found else 'missing'} log={log_file.relative_to(ROOT)}")
    return code or (0 if found else 4)


def host_verify(role, changed, stamp):
    """Run the §4.5 checks this role's changed paths need; return failure summaries."""
    failures = []
    env = None
    if role == "backend" and os.name == "nt" and any(path.startswith("backend/") for path in changed):
        env = host.prepare()
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    for check_role, name, prefix, cwd, commands in HOST_CHECKS:
        if check_role != role or not any(rel.startswith(prefix) for rel in changed):
            continue
        log_file = LOG_DIR / f"{stamp}-host-{name.split()[0]}.log"
        output, code = "", 0
        for command in commands:
            if env and cwd == ROOT / "backend":
                command = [str(host.host_base() / "backend/Scripts/python.exe"), *command[1:]]
            argv = [shutil.which(command[0]) or command[0], *command[1:]]
            result = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
            output += f"$ (cd {cwd.relative_to(ROOT)}) {' '.join(command)}\n{result.stdout}{result.stderr}\n"
            code = result.returncode
            if code:
                break
        log_file.write_text(f"{output}[exit code {code}]\n", encoding="utf-8")
        print(f"[host {name}] exit={code} log={log_file.relative_to(ROOT)}")
        if code:
            if env and host.infrastructure_failure(code, output):
                raise host.HostError(f"{name} infrastructure failure, see {log_file.relative_to(ROOT)}")
            tail = "\n".join(output.strip().splitlines()[-TAIL_LINES:])
            failures.append(f"## {name} (exit {code}, cwd {cwd.relative_to(ROOT)})\n{tail}")
    return failures


def verify_and_fix(role, binary, changed, before, session):
    """Re-run checks on the host; resume the same session with the failures up to FIX_ROUNDS times."""
    for round_no in range(FIX_ROUNDS + 1):
        stamp = f"{datetime.now():%Y%m%d-%H%M%S-%f}"
        if any(not path.startswith(ROLES[role]["scope"]) for path in changed):
            return changed, 3
        try:
            failures = host_verify(role, changed, stamp)
        except (host.HostError, OSError, subprocess.TimeoutExpired) as exc:
            print(f"[host environment] {exc}", file=sys.stderr)
            return changed, host.ENV_EXIT
        if not failures:
            print(f"[host verify] passed after {round_no} fix round(s)")
            return changed, 0
        if round_no == FIX_ROUNDS or not session:
            print(f"[host verify] still failing after {round_no} fix round(s); orchestrator must review")
            return changed, 5
        answer = "Host verification failed. Fix the cause; do not weaken tests to pass.\n\n" + "\n\n".join(failures)
        prompt = f"Orchestrator answer:\n{answer}\nContinue the task. Reply in English."
        log_file = LOG_DIR / f"{stamp}-{role}-fix{round_no + 1}.log"
        command = build_command(role, binary, False, log_file, session)
        code, _ = run_logged(command, ROLES[role]["cwd"], log_file, prompt, role)
        changed = changed_paths(before, snapshot())
        if code:
            return changed, code
    return changed, 5


def report_scope(role, plan, changed, code):
    scope = ROLES[role]["scope"]
    outside = [rel for rel in changed if plan or not rel.startswith(scope)]
    print(f"[delegate {role}] exit={code} changed={len(changed)} outside-scope={len(outside)}")
    for rel in changed:
        print(f"  {'OUTSIDE ' if rel in outside else ''}{rel}")
    return 3 if outside else code


def refresh_windows_docker_access():
    """Reapply local consent when Docker Desktop recreates its named pipe."""
    if os.name != "nt":
        return
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Robot\DockerAccess") as key:
            account, _ = winreg.QueryValueEx(key, str(ROOT))
    except FileNotFoundError:
        return
    script = r"""
$ErrorActionPreference = 'Stop'
$pipePath = '\\.\pipe\docker_engine'
$acl = Get-Acl -LiteralPath $pipePath
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $env:ROBOT_DOCKER_ACCOUNT, 'Read,Write,Synchronize', 'Allow')
if ($acl.Access | Where-Object {
    $_.IdentityReference -eq $rule.IdentityReference -and
    $_.AccessControlType -eq $rule.AccessControlType -and
    ($_.FileSystemRights -band $rule.FileSystemRights) -eq $rule.FileSystemRights
}) { exit 0 }
$acl.AddAccessRule($rule)
# Update only the DACL. Writing the audit descriptor requires extra privileges.
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class PipeAcl {
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool SetFileSecurity(string path, uint info, byte[] descriptor);
}
'@
if (![PipeAcl]::SetFileSecurity($pipePath, 4, $acl.GetSecurityDescriptorBinaryForm())) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
}
"""
    result = subprocess.run(
        ["pwsh", "-NoProfile", "-NonInteractive", "-Command", script],
        env={**os.environ, "ROBOT_DOCKER_ACCOUNT": account},
    )
    if result.returncode:
        print("Docker access refresh failed. Check Docker Desktop and the pipe ACL.", file=sys.stderr)


def run_task(args, binary, stamp):
    log_file = LOG_DIR / f"{stamp}-{args.role}.log"
    session = (args.session or last_session(args.role)) if args.resume else None
    if args.resume and not session:
        sys.exit("no recorded session to resume; pass --session <id>")
    command = build_command(args.role, binary, args.plan, log_file, session)
    if args.session and session != last_session(args.role):
        history = session_path(args.role).with_suffix(".history")
        if not history.exists() or session not in history.read_text(encoding="utf-8").splitlines():
            print(f"[delegate {args.role}] Unknown session for this role", file=sys.stderr)
            return 4
    if args.role == "backend" and not args.plan and os.name == "nt":
        try:
            host.prepare()
        except (host.HostError, OSError) as exc:
            print(f"[host environment] {exc}", file=sys.stderr)
            return host.ENV_EXIT
        refresh_windows_docker_access()
    if args.resume:
        prompt = f"Orchestrator answer:\n{args.task}\nContinue the task. Reply in English."
    else:
        prompt = build_prompt(args.role, args.task, args.plan)
    if args.role == "frontend":
        prompt = "Read ../AGENTS.md first. Follow the frontend scope and UI rules in sections 7.1-7.3 and 7.6.\n" + prompt
    cwd = ROLES[args.role]["cwd"]
    before, before_tree = snapshot(), tree_snapshot()
    code, found = run_logged(command, cwd, log_file, prompt, args.role)
    if not code:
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
    modes.add_argument("--verify-only", action="store_true", help="run both backend suites on the host without an agent")
    modes.add_argument("--resume", action="store_true", help="continue this role's last recorded session; task is the answer")
    parser.add_argument("--session", help="with --resume: continue this session id instead of the last recorded one")
    args = parser.parse_args()
    if args.verify_only:
        if args.role != "backend" or args.task or args.session:
            parser.error("use backend --verify-only without a task or session")
        return verify_and_fix("backend", None, ["backend/knowledge/"], {}, None)[1]
    if args.smoke == bool(args.task and args.task.strip()):
        parser.error("provide a task or --smoke")
    if args.session is not None and not args.resume:
        parser.error("--session needs --resume")
    binary = find_binary(ROLES[args.role]["binary"])
    if not binary:
        parser.exit(127, f"{ROLES[args.role]['binary']} CLI was not found. Report this instead of doing the work.\n")
    stamp = f"{datetime.now():%Y%m%d-%H%M%S-%f}"
    if args.smoke:
        return smoke(args.role, binary, LOG_DIR / f"{stamp}-{args.role}.log")
    return run_task(args, binary, stamp)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
