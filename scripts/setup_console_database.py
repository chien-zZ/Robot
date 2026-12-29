"""Explicit admin database cutover. Run before Alembic, with application writers stopped."""
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from pathlib import Path

from setup_console import DATABASE_VOLUME, PGDATA, PROJECT, STATE, database_config, database_name, prepare, verify_database_mount

LEGACY_DATABASE = os.environ.get("ECHO_PREVIOUS_DATABASE") or None
if LEGACY_DATABASE and (
    not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", LEGACY_DATABASE)
    or LEGACY_DATABASE in {"postgres", "template0", "template1", database_name()}
):
    raise SystemExit("请核实 ECHO_PREVIOUS_DATABASE，仅允许指定不同的原应用库名。")
PROJECT_LABEL = "com.docker.compose.project"
BOOTSTRAP_LABEL = "io.robot.console.bootstrap"
IDENTITY = "SELECT system_identifier::text || '/' || extract(epoch FROM pg_postmaster_start_time()) FROM pg_control_system()"
COMPOSE = ("compose", "-p", PROJECT, "-f", str(STATE / "compose.json"))


def docker(*args, **kwargs):
    return subprocess.run(("docker", *args), check=True, **kwargs)


def text(*args):
    return docker(*args, stdout=subprocess.PIPE).stdout.decode("utf-8").strip()


def database_volume(settings_path, marker, volume_name, *, initialize=False):
    volumes = text("volume", "ls", "--format", "{{.Name}}").splitlines()
    token = marker.read_text(encoding="ascii").strip() if marker.exists() else None
    if volume_name not in volumes:
        private = (settings_path, STATE / "compose.json", STATE / "admin-password.txt", *STATE.glob("*.sqlite3*"))
        if volume_name != DATABASE_VOLUME or any(path.exists() for path in private) or any(
            name.startswith(f"{PROJECT}_") for name in volumes
        ):
            raise SystemExit("已有管理台缺少数据库卷；请恢复原卷，部署不会创建替代卷。")
        if LEGACY_DATABASE:
            raise SystemExit("指定了原库名，不能初始化新存储。")
        if not initialize and not token:
            raise SystemExit("未选择已有存储。请设置 ECHO_CONSOLE_DIR，只有全新安装可使用 --initialize。")
        if not token:
            token = secrets.token_hex(24)
            with marker.open("x", encoding="ascii") as stream:
                stream.write(token)
        docker("volume", "create", "--label", f"{PROJECT_LABEL}={PROJECT}", "--label", "com.docker.compose.volume=database",
               "--label", f"{BOOTSTRAP_LABEL}={token}", volume_name)
    labels = json.loads(text("volume", "inspect", "--format", "{{json .Labels}}", volume_name)) or {}
    owner = (labels.get(PROJECT_LABEL), labels.get("com.docker.compose.volume"))
    if owner == (None, None) and volume_name != DATABASE_VOLUME and not token:
        # A separately restored external volume must already belong to the selected Compose container.
        verify_container(required=True, volume_name=volume_name)
    elif owner != (PROJECT, "database"):
        raise SystemExit("数据库卷标签不匹配；请核对原部署的 Docker 主机与数据库卷。")
    if token and labels.get(BOOTSTRAP_LABEL) != token:
        raise SystemExit("首次初始化记录与数据库卷不匹配；请核对 Docker 主机与数据库卷。")
    if not settings_path.is_file() and (not token or (STATE / "compose.json").exists()):
        raise SystemExit("检测到已有管理台数据但缺少 settings.json，请从备份恢复原配置。")
    return bool(token)


def verify_container(required=False, *, volume_name=None):
    if volume_name is None:
        volume_name = database_config()[1]
    # An external volume may still be referenced by a stopped restore container.
    status = "-aq" if volume_name == DATABASE_VOLUME else "-q"
    containers = text("ps", status, "--no-trunc", "--filter", f"volume={volume_name}").splitlines()
    selected = text(*COMPOSE, "ps", "-aq", "database").splitlines()
    if not containers and not selected and not required:
        return None
    if len(selected) == 1:
        container = text("inspect", "--format", "{{.Id}}", selected[0])
        if any(other != container for other in containers) or (volume_name == DATABASE_VOLUME and containers != [container]):
            raise SystemExit("数据库卷仍被其他容器使用；未启动数据库容器。")
        labels = json.loads(text("inspect", "--format", "{{json .Config.Labels}}", container)) or {}
        directory = labels.get("com.docker.compose.project.working_dir")
        mounts = json.loads(text("inspect", "--format", "{{json .Mounts}}", container))
        expected_project = labels.get(PROJECT_LABEL) == PROJECT and labels.get("com.docker.compose.service") == "database"
        expected_mount = any(mount.get("Type") == "volume" and mount.get("Name") == volume_name
                             and mount.get("Destination") == PGDATA for mount in mounts)
        if expected_project and expected_mount and directory and Path(directory).resolve() == STATE.resolve():
            return container
    raise SystemExit("数据库容器、工作目录或数据卷不匹配；请核对 Compose 项目后重试。")


def container_identity(container):
    for _ in range(45):
        result = subprocess.run(("docker", "exec", container, "pg_isready", "-h", "127.0.0.1", "-q", "-U", "postgres"),
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode == 0:
            return text("exec", container, "psql", "-XwAt", "-U", "postgres", "-d", "postgres", "-c", IDENTITY)
        time.sleep(2)
    raise SystemExit("数据库尚未就绪，请查看 所选配置目录的 database 服务日志。")


def validate_archive(container, archive):
    with archive.open("rb") as stream:
        docker("exec", "-i", container, "pg_restore", "--exit-on-error", "--file=/dev/null", stdin=stream)


def backup(container, database, destination=None):
    directory = destination.parent if destination else STATE / "backups"
    directory.mkdir(mode=0o700, exist_ok=True)
    # A completed file is published only after successful dump and full archive read.
    with tempfile.NamedTemporaryFile(prefix=f"{database}-", suffix=".partial", dir=directory, delete=False) as stream:
        partial = directory / os.path.basename(stream.name)
        try:
            docker("exec", container, "pg_dump", "-w", "-U", "postgres", "-d", database,
                   "--exclude-table-data=public.body", "-Fc", stdout=stream)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            stream.close()
            partial.unlink(missing_ok=True)
            raise
    try:
        validate_archive(container, partial)
        archive = destination or partial.with_suffix(".dump")
        partial.replace(archive)
    finally:
        partial.unlink(missing_ok=True)
    print(f"已备份数据库：{archive}", flush=True)


def active_connections(connection, oid, database, exclude_pid=None):
    return connection.execute(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datid = %s AND pid IS DISTINCT FROM %s) OR "
        "EXISTS (SELECT FROM pg_prepared_xacts WHERE database = %s)", (oid, exclude_pid, database),
    ).fetchone()[0]


def reconcile_database(connection, canonical, identity, make_backup, fresh, quiesce=lambda: None):
    from psycopg import sql

    def names():
        return dict(connection.execute("SELECT datname, oid FROM pg_database WHERE datname IN (%s, %s)",
                                       (LEGACY_DATABASE, canonical)).fetchall())

    if connection.execute(IDENTITY).fetchone()[0] != identity:
        raise SystemExit("本机配置端口指向其他 PostgreSQL 集群；未执行数据库切换。")
    version, vector_available = connection.execute(
        "SELECT current_setting('server_version_num')::integer, "
        "EXISTS (SELECT FROM pg_available_extensions WHERE name = 'vector')"
    ).fetchone()
    if not 160000 <= version < 170000 or not vector_available:
        raise SystemExit("管理台需要提供 pgvector（vector 扩展）的 PostgreSQL 16；请参照部署手册准备数据库镜像。")
    if not connection.execute("SELECT pg_try_advisory_lock(hashtextextended(%s, 0))", (canonical,)).fetchone()[0]:
        raise SystemExit("另一个数据库切换正在执行。")
    current = names()
    if set(current) == {canonical}:
        return current[canonical]
    if not LEGACY_DATABASE or set(current) != {LEGACY_DATABASE} or fresh:
        raise SystemExit(f"数据库名称状态不符合预期（现有：{', '.join(sorted(current)) or '无'}）；请核对原卷与备份。")
    oid = current[LEGACY_DATABASE]
    quiesce()
    if active_connections(connection, oid, LEGACY_DATABASE):
        raise SystemExit("旧数据库仍有连接或预备事务；请处理后重试。")
    make_backup(oid)
    with connection.transaction():
        connection.execute("SET LOCAL lock_timeout = '5s'")
        connection.execute("LOCK TABLE pg_catalog.pg_database IN SHARE ROW EXCLUSIVE MODE")
        if names() != current:
            raise SystemExit("备份期间数据库身份发生变化；未执行重命名。")
        connection.execute(sql.SQL("ALTER DATABASE {} RENAME TO {}").format(sql.Identifier(LEGACY_DATABASE), sql.Identifier(canonical)))
        if names() != {canonical: oid}:
            raise SystemExit("重命名后数据库 OID 校验失败；重命名已回滚。")
    print(f"已将 {LEGACY_DATABASE} 重命名为 {canonical}（OID {oid}）。")
    return oid


def deploy_database(mode="deploy", run_upgrade=None, *, initialize=False):
    import psycopg

    STATE.mkdir(mode=0o700, exist_ok=True)
    settings_path = STATE / "settings.json"
    marker = STATE / "database.bootstrap"
    try:
        _, volume_name = database_config()
        fresh = database_volume(settings_path, marker, volume_name, initialize=initialize)
        if not fresh and not (STATE / "compose.json").is_file():
            raise SystemExit("已有管理台缺少 compose.json；请从备份恢复原配置和数据库镜像。")
        if (STATE / "compose.json").is_file() and mode != "daily":
            verify_compose_volume(volume_name)
        if not settings_path.is_file() or mode != "daily":
            prepare()
        settings = json.loads(settings_path.read_text(encoding="utf-8"))
        canonical = database_name()
        verify_compose_volume(volume_name)
        container = verify_container(volume_name=volume_name)
        local_image = ("--pull", "never") if mode == "daily" else ()
        if not fresh:
            verify_pgdata(container, local_image)
        docker(*COMPOSE, "up", "-d", "--no-recreate", "--no-deps", *local_image, "database")
        container = verify_container(required=True, volume_name=volume_name)
        identity = container_identity(container)
        options = dict(host="127.0.0.1", port=settings["databasePort"], user="postgres", password=settings["databasePassword"],
                       connect_timeout=5, autocommit=True)
        with psycopg.connect(dbname="postgres", **options) as maintenance:
            if run_upgrade is not None:
                run_upgrade(maintenance, options, canonical, identity, container, fresh)
                marker.unlink(missing_ok=True)
                return
            oid = reconcile_database(maintenance, canonical, identity, lambda _oid: backup(container, LEGACY_DATABASE), fresh)
            with psycopg.connect(dbname=canonical, **options) as target:
                if target.execute(IDENTITY).fetchone()[0] != identity or target.execute(
                    "SELECT oid FROM pg_database WHERE datname = current_database()"
                ).fetchone()[0] != oid:
                    raise SystemExit("目标数据库身份校验失败；请核对卷与端口后重试。")
        marker.unlink(missing_ok=True)
        print(f"数据库已就绪：{canonical}（OID {oid}）。")
    except psycopg.errors.ObjectInUse:
        raise SystemExit("切换时发现数据库仍有连接或预备事务；备份已保留，请停止写入后重试。") from None
    except psycopg.Error as error:
        raise SystemExit(f"数据库检查或切换失败（SQLSTATE {error.sqlstate or '连接失败'}）；请核对数据库状态与端口后重试。") from None
    except subprocess.CalledProcessError as error:
        raise SystemExit(f"Docker 数据库步骤失败（退出码 {error.returncode}）；请检查上方错误后重试。") from None


def verify_compose_volume(volume_name):
    config = json.loads(text(*COMPOSE, "config", "--format", "json"))
    volume = config.get("volumes", {}).get("database", {})
    verify_database_mount(config.get("services", {}).get("database", {}))
    external_ok = volume_name == DATABASE_VOLUME or volume.get("external") is True
    if volume.get("name") != volume_name or not external_ok:
        raise SystemExit("Compose 数据库配置和已校验的数据卷不匹配；未启动数据库容器。")


def verify_pgdata(container, pull_options):
    check = f'test "$(cat {PGDATA}/PG_VERSION)" = 16 || {{ echo "数据库卷缺少 PostgreSQL 16 数据；请恢复原卷。" >&2; exit 1; }}'
    if container and text("inspect", "--format", "{{.State.Running}}", container) == "true":
        docker("exec", container, "sh", "-ec", check)
    else:
        docker(*COMPOSE, "run", "--rm", "--no-deps", "-T", *pull_options, "--entrypoint", "sh", "database", "-ec", check)
