"""Prepare a single local Agent WeChat profile and its read/send credential."""
import json
import argparse
import subprocess
from pathlib import Path

from setup_qq import create_private
from setup_wechat_windows import setup_windows


ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ["docker", "compose", "-f", "compose.wechat.yaml"]


def wx(cmd, *args):
    return json.loads(subprocess.check_output([*cmd, *args], cwd=ROOT, encoding="utf-8"))


def initialize(cmd, credential, prefix="", console=True):
    if not any(row["id"] == "robot" for row in wx(cmd, "accounts", "list")["items"]):
        try:
            wx(cmd, "accounts", "create", "robot")
        except subprocess.CalledProcessError:
            # Windows can persist the profile before reporting a create error.
            if wx(cmd, "--account", "robot", "auth", "status").get("id") != "robot":
                raise
    if not credential.exists():
        scope = ["--scopes", "read", "--scopes", "send"]
        if console:
            scope.extend(["--scopes", "login"])
        issued = wx(cmd, "tokens", "create", "console" if console else "personal-reply", "--accounts", "robot", *scope)
        create_private(credential, prefix + "AGENT_WECHAT_TOKEN=" + issued["token"] + "\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--console", action="store_true", help="Hand replies and login to the management console")
    parser.add_argument("--windows-native", action="store_true", help="Use the Windows network for managed WeChat")
    args = parser.parse_args()
    runtime = ROOT / ".wechat-runtime"
    runtime.mkdir(mode=0o700, exist_ok=True)
    if args.windows_native:
        if not args.console:
            parser.error("--windows-native requires --console")
        setup_windows(runtime, initialize)
        print("Windows WeChat ready. Restart the console and select the WeChat instance.")
        return
    config = runtime / "bot.local.json"
    if not config.exists():
        config.write_bytes((ROOT / "bot.example.json").read_bytes())
    subprocess.run(COMPOSE + ["up", "-d", "--wait", "wechat-hub"], cwd=ROOT, check=True)
    cmd = COMPOSE + ["exec", "-T", "wechat-hub", "wx", "--json"]
    initialize(cmd, runtime / "agent.env", console=False)
    managed = runtime / "console.env"
    if args.console:
        initialize(cmd, managed, "WECHAT_MANAGED=1\n")
    if managed.exists():
        subprocess.run(COMPOSE + ["up", "-d", "--build", "--wait", "wechat-bot"], cwd=ROOT, check=True)
        print("Open the management console and select the WeChat instance.")
        return
    print("Agent WeChat ready. Scan with:")
    print("docker compose -f compose.wechat.yaml exec wechat-hub wx --account robot auth login")


if __name__ == "__main__":
    main()
