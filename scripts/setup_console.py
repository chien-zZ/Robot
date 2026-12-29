"""Prepare the Web application configuration and its PostgreSQL service."""
import argparse
import json
import os
import re
import secrets
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE = Path(os.environ.get("ECHO_CONSOLE_DIR", ROOT / ".echo-console"))
if not STATE.is_absolute():
    raise SystemExit("ECHO_CONSOLE_DIR 必须是配置目录的绝对路径。")


def project_name():
    compose = STATE / "compose.json"
    if not compose.exists():
        return "echo-console-local"
    name = json.loads(compose.read_text(encoding="utf-8")).get("name")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name):
        raise SystemExit("请在 compose.json 明确指定原数据库的 Compose 项目名 name。")
    return name


PROJECT = project_name()
DATABASE_VOLUME = f"{PROJECT}_database"
DATABASE_IMAGE = "pgvector/pgvector:0.8.2-pg16-bookworm"
PGDATA = "/var/lib/postgresql/data"


def database_name():
    path = ROOT / "backend/console-db/database-name.json"
    return json.loads(path.read_text(encoding="utf-8"))


def console_ports():
    path = ROOT / "backend/console-ports.json"
    return json.loads(path.read_text(encoding="utf-8"))


def listener_port(field):
    settings = json.loads((STATE / "settings.json").read_text(encoding="utf-8"))
    port = settings.get(field)
    if field == "webChatPort" and port is None:
        return 9090
    if type(port) not in (int, float) or not 1 <= port <= 65535 or int(port) != port:
        raise SystemExit(f"管理台配置中的 {field} 无效")
    return int(port)


def admin_port():
    port = listener_port("port")
    ports = console_ports()
    return ports["defaultAdminPort"] if port == ports["legacyAdminPort"] else port


def save(path, data):
    temporary = path.with_suffix(".new")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
    temporary.replace(path)


def prepare():
    settings_path = STATE / "settings.json"
    if settings_path.is_file():
        settings = json.loads(settings_path.read_text(encoding="utf-8"))
    else:
        if (STATE / "compose.json").exists():
            raise SystemExit("请从备份恢复原 settings.json。")
        settings = {
            "databasePassword": secrets.token_hex(24),
            "key": secrets.token_hex(32),
            "port": console_ports()["defaultAdminPort"], "databasePort": 25433,
        }
        save(settings_path, settings)
    write_compose(settings)


def verify_database_mount(service):
    mounts = service.get("volumes")
    if isinstance(mounts, list) and len(mounts) == 1:
        mount = mounts[0]
        if mount in (f"database:{PGDATA}", f"database:{PGDATA}:rw"):
            return
        if (isinstance(mount, dict) and mount.get("type") == "volume" and mount.get("source") == "database"
                and mount.get("target") == PGDATA and not mount.get("read_only") and not mount.get("volume", {}).get("subpath")):
            return
    raise SystemExit("Compose 数据库服务挂载与数据卷不匹配，请核对原配置。")


def database_config():
    compose_path = STATE / "compose.json"
    if not compose_path.is_file():
        return DATABASE_IMAGE, DATABASE_VOLUME
    deployed = json.loads(compose_path.read_text(encoding="utf-8"))
    verify_database_mount(deployed["services"]["database"])
    volume = deployed["volumes"]["database"] or {}
    if volume.get("external") is True:
        name = volume.get("name")
        if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]+", name):
            raise SystemExit("Compose 外部数据库卷名称无效，请核对部署配置。")
    elif not volume or volume.get("name") == DATABASE_VOLUME:
        # Older Compose files used the project-scoped default volume.
        name = DATABASE_VOLUME
    else:
        raise SystemExit("自定义数据库卷必须在 Compose 中明确声明为外部卷。")
    return deployed["services"]["database"]["image"], name


def database_image():
    return database_config()[0]


def write_compose(settings):
    image, volume_name = database_config()
    services = {"database": {
        "image": image, "restart": "unless-stopped",
        "environment": {"POSTGRES_DB": database_name(), "POSTGRES_PASSWORD": settings["databasePassword"]},
        "ports": [f"127.0.0.1:{settings['databasePort']}:5432"], "volumes": [f"database:{PGDATA}"],
    }}
    volumes = {"database": {"external": True, "name": volume_name}}
    save(STATE / "compose.json", {"name": PROJECT, "services": services, "volumes": volumes})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--chat-port", action="store_true")
    operation.add_argument("--database-name", action="store_true")
    operation.add_argument("--database-image", action="store_true")
    operation.add_argument("--admin-port", action="store_true")
    args = parser.parse_args()
    if args.chat_port:
        print(listener_port("webChatPort"))
    elif args.database_name:
        print(database_name())
    elif args.database_image:
        print(database_image())
    elif args.admin_port:
        print(admin_port())
    else:
        parser.print_help()
