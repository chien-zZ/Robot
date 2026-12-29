"""Check the Windows host before running fixed backend suites. No elevation."""

import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
KNOWLEDGE = ROOT / "backend/knowledge"
ENV_EXIT = 6


class HostError(RuntimeError):
    """A verification prerequisite failed outside the repair loop."""


def infrastructure_failure(code, output):
    if code & 0xffffffff in (0xc0000142, 0xc06d007e):
        return True
    for line in output.casefold().splitlines():
        if "importerror: dll load failed while importing _ctypes" in line:
            return True
        if re.search(r"(?:exit status |returncode=|assert |windows error )"
                     r"(?:3221225794|-1073741502|3228369022|-1066598274|0xc0000142|0xc06d007e)\b", line):
            return True
        if "runtimeerror: disposable postgresql docker command failed" in line and any(marker in line for marker in (
            "permission denied while trying to connect", "cannot connect to the docker daemon",
            "error during connect:", "failed to connect to the docker api at npipe:",
        )):
            return True
    return False


def run(label, *args, env=None, cwd=ROOT, timeout=30):
    try:
        result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HostError(f"{label}: {exc}") from exc
    if result.returncode:
        detail = (result.stderr or result.stdout).strip()[-1200:]
        raise HostError(f"{label} exit={result.returncode}: {detail}")
    return result.stdout.strip()


def host_identity():
    groups = run("integrity", "whoami", "/groups")
    if "S-1-16-8192" not in groups or "codexsandboxusers" in groups.casefold():
        raise HostError("Run from a regular medium-integrity Windows host account outside the Codex sandbox.")
    print(f"Host: {run('account', 'whoami')} Medium", flush=True)


def host_base():
    key = hashlib.sha256(ROOT.as_posix().lower().encode()).hexdigest()[:12]
    local = os.getenv("LOCALAPPDATA")
    if not local or not Path(local).is_absolute():
        raise HostError("Windows local application data directory unavailable")
    base = (Path(local) / "Robot/verification" / key).resolve()
    if base.is_relative_to(ROOT):
        raise HostError("Host environment must be outside the checkout")
    return base


def host_env():
    env = {k: v for k, v in os.environ.items() if k not in {
        "PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "UV_NO_SYNC", "UV_FROZEN", "UV_PROJECT", "DOCKER_CONTEXT",
    }}
    knowledge = host_base() / "knowledge"
    env.update(UV_PROJECT_ENVIRONMENT=str(knowledge), UV_LINK_MODE="copy",
               ECHO_TEST_KNOWLEDGE_PYTHON=str(knowledge / "Scripts/python.exe"),
               PYTHONNOUSERSITE="1", PYTHONUTF8="1", DOCKER_HOST="npipe:////./pipe/docker_engine")
    return env


def probe():
    host_identity()
    import _ctypes
    import ssl
    import pytest

    print(sys.executable, _ctypes.__file__, ssl.OPENSSL_VERSION, pytest.__version__)
    if Path(sys.prefix).resolve() != Path(sys.argv[2]).resolve():
        raise HostError("Unexpected virtual environment")
    with tempfile.TemporaryDirectory(prefix="robot-host-") as directory:
        Path(directory, "probe").write_bytes(b"ok")
    print("Node", run("Node startup", "node", "--version"))
    print("Docker", run("Docker engine pipe", "docker", "version", "--format", "{{.Server.Version}}"))


def prepare():
    """Backend pytest also launches knowledge workers through Node."""
    host_identity()
    env = host_env()
    for name in ("backend", "knowledge"):
        folder = host_base() / name
        exe = folder / "Scripts/python.exe"
        if not exe.resolve().is_relative_to(host_base()):
            raise HostError(f"Unexpected interpreter path: {exe}")
        if name == "knowledge":
            run("knowledge lock", "uv", "sync", "--locked", "--extra", "dev", "--python", "3.12",
                cwd=KNOWLEDGE, env=env, timeout=300)
        else:
            if not exe.exists():
                run("backend venv", "uv", "venv", "--python", "3.12", folder, env=env)
            run("backend dependencies", "uv", "pip", "install", "--python", exe, "-r",
                "backend/console-db/requirements.txt", "pytest==9.2.0", env=env, timeout=300)
        launcher = [exe]
        if name == "knowledge":
            launcher = ["node", "--eval", (
                "const python = process.env.ECHO_TEST_KNOWLEDGE_PYTHON;"
                "require('node:child_process').execFileSync(python, process.argv.slice(1),"
                " {stdio: 'inherit', windowsHide: true, timeout: 70000});"
            ), "--"]
        print(run(f"{name} probe", *launcher, "-I", "-B", __file__, "--probe", folder, env=env, timeout=75))
    return env


if __name__ == "__main__":
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "--probe":
            probe()
        else:
            prepare()
    except (HostError, OSError, ImportError) as exc:
        print(f"[host environment] {exc}", file=sys.stderr)
        sys.exit(ENV_EXIT)
