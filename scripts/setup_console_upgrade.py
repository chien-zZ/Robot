"""Apply the checkout's Alembic graph to the verified console database."""
import argparse
import os
import subprocess
from contextlib import contextmanager, nullcontext

import psycopg
from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

import setup_console_database as database
from setup_console import ROOT
from setup_console_backups import RevisionBackups


@contextmanager
def startup_lock(state, filename="start.lock"):
    state.mkdir(mode=0o700, exist_ok=True)
    with (state / filename).open("a+b") as lock:
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise SystemExit("另一个启动或数据库升级任务正在执行。") from None
        yield


def stop_console(mode):
    if mode != "daily":
        return
    unit = "echo-console.service"
    status = subprocess.run(("systemctl", "is-active", unit), capture_output=True, text=True)
    if status.stdout.strip() not in {"inactive", "failed"}:
        admin = () if os.geteuid() == 0 else ("sudo",)
        if subprocess.run((*admin, "systemctl", "stop", unit)).returncode:
            raise SystemExit("无法停止管理台服务，数据库未迁移。")


def revision_graph(config):
    scripts = ScriptDirectory.from_config(config)
    heads = scripts.get_heads()
    if len(heads) != 1:
        raise SystemExit("迁移图必须有唯一目标版本，请检查当前代码。")
    return [entry.revision for entry in scripts.walk_revisions()] + ["base"]


def current_revision(connection, graph):
    heads = MigrationContext.configure(connection).get_current_heads()
    if not heads:
        return "base"
    if len(heads) == 1 and heads[0] in graph[:-1]:
        return heads[0]
    raise SystemExit(f"数据库版本不属于当前迁移图：{', '.join(heads)}")


@contextmanager
def verified_connection(options, name, identity, oid):
    connect = options | {"autocommit": False, "options": "-c lock_timeout=5s"}
    engine = create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(dbname=name, **connect), poolclass=NullPool)
    with engine.connect() as connection:
        if connection.execute(text(database.IDENTITY)).scalar_one() != identity or connection.execute(text(
            "SELECT oid FROM pg_database WHERE datname = current_database()"
        )).scalar_one() != oid:
            raise SystemExit("目标数据库身份校验失败，请核对卷与端口后重试。")
        connection.rollback()
        yield connection


def migrate(connection, maintenance, backups, canonical, oid, config, graph, previous, mode):
    source = current_revision(connection, graph)
    target = graph[0]
    if previous and previous != source:
        raise SystemExit("切换后数据库版本不一致，请核对数据库状态。")
    if source != target:
        if previous is None:
            stop_console(mode)
        pid = connection.execute(text("SELECT pg_backend_pid()")).scalar_one()
        if database.active_connections(maintenance, oid, canonical, pid):
            raise SystemExit("数据库仍有其他连接或预备事务，请停止写入后再迁移。")
        if previous is None:
            backups.protect(canonical, source, refresh=True)
        if database.active_connections(maintenance, oid, canonical, pid) or current_revision(connection, graph) != source:
            raise SystemExit("备份期间数据库连接或版本发生变化，未执行迁移。")
        backups.mark_pending(target)
        connection.rollback()
        config.attributes["connection"] = connection
        command.upgrade(config, target)
        if current_revision(connection, graph) != target:
            raise SystemExit("迁移未到达当前代码的目标版本。")
    connection.rollback()
    backups.protect(canonical, target)
    backups.prune(graph[1:])
    print(f"管理台数据库已就绪，Alembic 版本：{target}。", flush=True)


def upgrade_connected(maintenance, options, canonical, identity, container, fresh, config, graph, mode):
    previous = None
    backups = None

    def protect_legacy(oid):
        nonlocal previous, backups
        with verified_connection(options, database.LEGACY_DATABASE, identity, oid) as connection:
            previous = current_revision(connection, graph)
        backups = RevisionBackups(database.STATE / "backups", identity, oid, container)
        backups.protect(database.LEGACY_DATABASE, previous, refresh=True)

    oid = database.reconcile_database(maintenance, canonical, identity, protect_legacy, fresh, lambda: stop_console(mode))
    with verified_connection(options, canonical, identity, oid) as connection:
        backups = backups or RevisionBackups(database.STATE / "backups", identity, oid, container)
        migrate(connection, maintenance, backups, canonical, oid, config, graph, previous, mode)


def upgrade_console(mode="standalone", config=None, *, initialize=False):
    config = config or Config(str(ROOT / "backend/console-db/alembic.ini"))
    graph = revision_graph(config)

    def run():
        if mode != "deploy" and (database.STATE / "deploy.pending").exists():
            raise SystemExit("上次部署尚未完成，请修复后重新运行 bash start.sh --deploy。")

        def connected(*args):
            upgrade_connected(*args, config, graph, mode)

        database.deploy_database(mode, connected, initialize=initialize)

    try:
        # Linux entry points already hold start.lock through service startup.
        entry = startup_lock(database.STATE) if mode == "standalone" else nullcontext()
        with entry, startup_lock(database.STATE, "database.upgrade.lock"):
            run()
    except (SQLAlchemyError, OSError) as error:
        raise SystemExit(f"数据库迁移或备份失败（{type(error).__name__}），请检查数据库日志和备份目录。") from None


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--daily", action="store_const", const="daily", dest="mode")
    modes.add_argument("--deploy", action="store_const", const="deploy", dest="mode")
    parser.add_argument("--initialize", action="store_true", help="仅首次安装允许创建新的数据库卷")
    args = parser.parse_args()
    if args.mode == "daily" and args.initialize:
        parser.error("日常启动不可初始化新存储。")
    upgrade_console(args.mode or "standalone", initialize=args.initialize)
