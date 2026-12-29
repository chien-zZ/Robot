"""Create isolated local QQ instances. Re-running preserves credentials and login volumes."""
import argparse
import json
import os
import re
import secrets
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / ".qq-console"
PROJECT = "qq-console-local"
DATABASE_VOLUME = f"{PROJECT}_database"
DATABASE_IMAGE = "pgvector/pgvector:0.8.2-pg16-bookworm"


def database_name():
    path = ROOT / "backend/console-db/database-name.json"
    return json.loads(path.read_text(encoding="utf-8"))


def console_ports():
    path = ROOT / "backend/console-ports.json"
    return json.loads(path.read_text(encoding="utf-8"))


def admin_port():
    settings = json.loads((STATE / "settings.json").read_text(encoding="utf-8"))
    port = settings.get("port")
    if type(port) not in (int, float) or not 1 <= port <= 65535 or int(port) != port:
        raise SystemExit("管理台配置中的 port 无效")
    ports = console_ports()
    return ports["defaultAdminPort"] if port == ports["legacyAdminPort"] else int(port)


def save(path, data):
    temporary = path.with_suffix(".new")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
    temporary.replace(path)


def erase_folder(name):
    folder = STATE / name
    expected = ROOT.resolve() / ".qq-console" / name
    if not re.fullmatch(r"qq-[0-9]{2,}", name) or folder.resolve() != expected:
        raise ValueError("实例目录校验失败")
    if folder.exists():
        shutil.rmtree(folder)


def configure_wechat(settings, enable, removing, forget):
    if enable:
        if settings.get("wechat") == "removing":
            raise SystemExit("请先完成微信实例删除")
        settings["wechat"] = "active"
    elif removing == "wechat-01":
        if settings.get("wechat") is False:
            raise SystemExit("微信实例不存在")
        settings["wechat"] = "removing"
    elif forget == "wechat-01":
        if settings.get("wechat") != "removing":
            raise SystemExit("微信实例尚未开始删除")
        settings["wechat"] = False


def prepare(slots=None, removing=None, forget=None, enable_wechat=False):
    STATE.mkdir(mode=0o700, exist_ok=True)
    settings_path = STATE / "settings.json"
    settings = json.loads(settings_path.read_text(encoding="utf-8")) if settings_path.exists() else {
        "databasePassword": secrets.token_hex(24),
        "key": secrets.token_hex(32), "slots": [], "wechat": False,
        "port": console_ports()["defaultAdminPort"], "databasePort": 25433,
    }
    instances = settings["slots"]
    if slots is None:
        slots = len(instances)
    maximum = max((int(item["id"][3:]) for item in instances), default=0)
    settings["lastNumber"] = max(settings.get("lastNumber", 0), maximum)
    configure_wechat(settings, enable_wechat, removing, forget)
    if (removing or forget) and (removing or forget) != "wechat-01":
        target = next((item for item in instances if item["id"] == (removing or forget)), None)
        if not target:
            raise SystemExit("实例不存在")
        if removing:
            target["removing"] = True
            save(settings_path, settings)
        else:
            if not target.get("removing"):
                raise SystemExit("实例尚未开始删除")
            erase_folder(target["id"])
            instances.remove(target)
        slots = len(instances)
    if slots < len(instances):
        raise SystemExit("已有实例将继续保留。如需停止回复，请在后台暂停授权。")
    while len(settings["slots"]) < slots:
        settings["lastNumber"] += 1
        used = {item["port"] for item in instances}
        port = next(port for port in range(23101, 23117) if port not in used)
        instances.append({"id": f"qq-{settings['lastNumber']:02}", "port": port, "token": secrets.token_hex(24)})
    if not forget:
        save(settings_path, settings)
    write_compose(settings)
    if forget:
        save(settings_path, settings)
    print(f"管理实例 {slots} 个。启动配置已写入 .qq-console/compose.json。")


def database_config():
    compose_path = STATE / "compose.json"
    if not compose_path.is_file():
        return DATABASE_IMAGE, DATABASE_VOLUME
    deployed = json.loads(compose_path.read_text(encoding="utf-8"))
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
        "ports": [f"127.0.0.1:{settings['databasePort']}:5432"], "volumes": ["database:/var/lib/postgresql/data"],
    }}
    volumes = {"database": {"external": True, "name": volume_name}}
    for slot in settings["slots"]:
        if slot.get("removing"):
            continue
        name = slot["id"]
        folder = STATE / name
        for sub in ("config", "cache"):
            (folder / sub).mkdir(mode=0o700, parents=True, exist_ok=True)
        path = folder / "config" / "onebot11.json"
        if not path.exists():
            listener = {"name": "console", "enable": True, "host": "0.0.0.0", "port": 3001, "token": slot["token"],
                        "messagePostFormat": "array", "reportSelfMessage": False, "heartInterval": 30000}
            save(path, {"network": {"websocketServers": [listener]}, "enableLocalFile2Url": False})
        volumes[name] = {}
        environment = {"MODE": "ws"}
        if os.name == "posix":
            # NapCat sets ownership on the mounted cache and configuration at startup.
            environment.update(NAPCAT_UID=str(os.getuid()), NAPCAT_GID=str(os.getgid()))
        services[name] = {
            "image": "mlikiowa/napcat-docker:v4.18.42", "pull_policy": "never", "hostname": name,
            "restart": "unless-stopped", "environment": environment,
            "ports": [f"127.0.0.1:{slot['port']}:3001"],
            "volumes": [f"{name}:/app/.config/QQ", f"./{name}/config:/app/napcat/config", f"./{name}/cache:/app/napcat/cache"],
        }
    save(STATE / "compose.json", {"name": PROJECT, "services": services, "volumes": volumes})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--slots", type=int, choices=range(1, 17))
    operation.add_argument("--mark-removing")
    operation.add_argument("--forget")
    operation.add_argument("--enable-wechat", action="store_true")
    operation.add_argument("--deploy-database", action="store_true")
    operation.add_argument("--database-name", action="store_true")
    operation.add_argument("--database-image", action="store_true")
    operation.add_argument("--admin-port", action="store_true")
    args = parser.parse_args()
    if args.deploy_database:
        from setup_console_upgrade import upgrade_console

        upgrade_console()
    elif args.database_name:
        print(database_name())
    elif args.database_image:
        print(database_image())
    elif args.admin_port:
        print(admin_port())
    else:
        prepare(args.slots, args.mark_removing, args.forget, args.enable_wechat)
