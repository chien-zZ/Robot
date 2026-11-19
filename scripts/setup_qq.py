"""Initialize the local QQ Docker configuration without changing existing login data."""

import json
import os
import secrets
from pathlib import Path


def create_private(path, content):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
        file.write(content)


def main():
    root = Path(__file__).resolve().parents[1]
    runtime = root / ".qq-runtime"
    config = runtime / "config"
    config.mkdir(mode=0o700, parents=True, exist_ok=True)
    environment = runtime / "compose.env"
    if not environment.exists():
        create_private(environment, "\n".join([
            "NAPCAT_IMAGE=mlikiowa/napcat-docker:v4.18.42",
            "WEBUI_TOKEN=" + secrets.token_hex(24),
            "QQ_TOKEN=" + secrets.token_hex(24),
            "QQ_ACCOUNT=",
            "",
        ]))
    settings = dict(line.split("=", 1) for line in environment.read_text(encoding="utf-8").splitlines() if "=" in line)
    onebot = config / "onebot11.json"
    if not onebot.exists():
        listener = {
            "name": "bot", "enable": True, "host": "127.0.0.1", "port": 3001,
            "messagePostFormat": "array", "reportSelfMessage": False, "enableForcePushEvent": True,
            "token": settings["QQ_TOKEN"], "debug": False, "heartInterval": 30000,
        }
        network = {"websocketServers": [listener], "httpServers": [], "httpClients": [], "websocketClients": []}
        create_private(onebot, json.dumps({"network": network, "enableLocalFile2Url": False}, indent=2))
    if not (root / "bot.local.json").exists():
        create_private(root / "bot.local.json", (root / "bot.example.json").read_text(encoding="utf-8"))
    print("QQ configuration ready.")


if __name__ == "__main__":
    main()
