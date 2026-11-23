"""Prepare a single local Agent WeChat profile and its read/send credential."""
import json
import argparse
import os
import subprocess
from pathlib import Path

from setup_wechat_windows import setup_windows


ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ["docker", "compose", "-f", "compose.wechat.yaml"]


def wx(cmd, *args):
    return json.loads(subprocess.check_output([*cmd, *args], cwd=ROOT, encoding="utf-8"))


def initialize(cmd, credential, prefix=""):
    if not any(row["id"] == "robot" for row in wx(cmd, "accounts", "list")["items"]):
        try:
            wx(cmd, "accounts", "create", "robot")
        except subprocess.CalledProcessError:
            # Windows can persist the profile before reporting a create error.
            if wx(cmd, "--account", "robot", "auth", "status").get("id") != "robot":
                raise
    if not credential.exists():
        issued = wx(cmd, "tokens", "create", "console", "--accounts", "robot", "--scopes", "read", "--scopes", "send", "--scopes", "login")
        with os.fdopen(os.open(credential, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
            file.write(prefix + "AGENT_WECHAT_TOKEN=" + issued["token"] + "\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--console", action="store_true", help=argparse.SUPPRESS)  # Older management installations pass this flag.
    parser.add_argument("--windows-native", action="store_true", help="Use the Windows network for managed WeChat")
    args = parser.parse_args()
    runtime = ROOT / ".wechat-runtime"
    runtime.mkdir(mode=0o700, exist_ok=True)
    if args.windows_native:
        setup_windows(runtime, initialize)
        print("Windows WeChat ready. Restart the console, then add or select WeChat.")
        return
    subprocess.run(COMPOSE + ["up", "-d", "--wait", "wechat-hub"], cwd=ROOT, check=True)
    cmd = COMPOSE + ["exec", "-T", "wechat-hub", "wx", "--json"]
    initialize(cmd, runtime / "console.env")
    subprocess.run(COMPOSE + ["up", "-d", "--build", "--wait", "wechat-bot"], cwd=ROOT, check=True)
    print("Open the management console and add or select the WeChat instance.")


if __name__ == "__main__":
    main()
