"""Run with the console venv against a disposable Docker PostgreSQL 16 project."""
import json
import socket
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

import psycopg

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import setup_console as setup


def seed_data(connection):
    connection.execute("CREATE ROLE cutover_fixture")
    connection.execute("CREATE TABLE preserved (payload text)")
    connection.execute("INSERT INTO preserved VALUES ('seeded')")
    connection.execute("GRANT SELECT ON preserved TO cutover_fixture")


def scenario(state, project, port):
    setup.STATE = state
    setup.PROJECT = project
    setup.DATABASE_VOLUME = f"{project}_database"
    import setup_console_database as cutover

    canonical = setup.database_name()
    legacy = cutover.LEGACY_DATABASE
    settings = state / "settings.json"
    compose = state / "compose.json"
    original_prepare = cutover.prepare

    def prepare_fixture():
        original_prepare()
        config = json.loads(settings.read_text(encoding="utf-8"))
        config["databasePort"] = port
        setup.save(settings, config)
        setup.write_compose(config)

    def rejected(message, action=cutover.deploy_database):
        try:
            action()
        except SystemExit as error:
            assert message in str(error), error
        else:
            raise AssertionError(f"Expected rejection: {message}")

    def archives():
        return sorted((state / "backups").glob("*.dump"))

    cutover.prepare = prepare_fixture
    cutover.deploy_database()
    assert not (state / "database.bootstrap").exists() and not archives()
    private = settings.read_bytes()
    config = json.loads(private)
    options = dict(host="127.0.0.1", port=port, user="postgres", password=config["databasePassword"], autocommit=True)
    print("PASS fresh initialization on a dedicated loopback port")
    with psycopg.connect(dbname=canonical, **options) as seed:
        seed_data(seed)
    with psycopg.connect(dbname="postgres", **options) as admin:
        oid = admin.execute("SELECT oid FROM pg_database WHERE datname = %s", (canonical,)).fetchone()[0]
        admin.execute(f"ALTER DATABASE {canonical} RENAME TO {legacy}")
        old_config = json.loads(compose.read_text(encoding="utf-8"))
        old_config["services"]["database"]["environment"]["POSTGRES_DB"] = legacy
        old_config["volumes"]["database"] = {}
        setup.save(compose, old_config)
        container = cutover.verify_container(required=True)
        rejected("其他 PostgreSQL 集群", lambda: cutover.reconcile_database(admin, canonical, "wrong", lambda: None, False))
        print("PASS wrong-cluster rejection")
        with psycopg.connect(dbname=legacy, **options) as active:
            rejected("仍有连接")
            assert active.execute("SELECT payload FROM preserved").fetchone() == ("seeded",)
            assert not archives()
        print("PASS active clients remain connected and no backup or rename proceeds")
        cutover.deploy_database()
        assert cutover.verify_container(required=True) == container
        assert settings.read_bytes() == private and len(archives()) == 1
        assert admin.execute("SELECT datname FROM pg_database WHERE oid = %s", (oid,)).fetchone() == (canonical,)
        with psycopg.connect(dbname=canonical, **options) as target:
            target.execute("SET ROLE cutover_fixture")
            assert target.execute("SELECT payload FROM preserved").fetchone() == ("seeded",)
        with archives()[0].open("rb") as archive:
            restore = cutover.docker("exec", "-i", container, "pg_restore", "--file=-", stdin=archive, stdout=subprocess.PIPE)
        assert b"seeded" in restore.stdout and b"cutover_fixture" in restore.stdout
        print("PASS legacy rename preserves OID, container, settings, data and role grants; backup contains seeded data")
        admin.execute(f"ALTER DATABASE {canonical} RENAME TO {legacy}")
        admin.execute(f"ALTER DATABASE {legacy} RENAME TO {canonical}")
        cutover.deploy_database()
        cutover.deploy_database()
        assert len(archives()) == 1 and settings.read_bytes() == private
        print("PASS manually renamed and repeated deployment without a second backup")
        admin.execute(f"CREATE DATABASE {legacy}")
        rejected("名称状态不符合预期")
        assert admin.execute("SELECT datname FROM pg_database WHERE oid = %s", (oid,)).fetchone() == (canonical,)
        admin.execute(f"DROP DATABASE {legacy}")
        admin.execute(f"ALTER DATABASE {canonical} RENAME TO parked_fixture")
        rejected("名称状态不符合预期")
        assert admin.execute("SELECT datname FROM pg_database WHERE oid = %s", (oid,)).fetchone() == ("parked_fixture",)
        print("PASS both database names and neither database name are rejected")
    missing_volume(cutover, project, rejected)


def missing_volume(cutover, project, rejected):
    cutover.DATABASE_VOLUME = f"{project}_missing"
    rejected("缺少数据库卷")
    assert cutover.DATABASE_VOLUME not in cutover.text("volume", "ls", "-q").splitlines()
    print("PASS missing volume is never recreated for existing settings")


if __name__ == "__main__":
    project = f"cutover-test-{uuid.uuid4().hex}"
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    scratch = ROOT / "tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=project, dir=scratch) as directory:
        state = Path(directory)
        try:
            scenario(state, project, port)
        finally:
            if (state / "compose.json").exists():
                subprocess.run(["docker", "compose", "-p", project, "-f", str(state / "compose.json"), "down"], check=True)
            volumes = subprocess.check_output(["docker", "volume", "ls", "-q"], text=True).splitlines()
            if f"{project}_database" in volumes:
                subprocess.run(["docker", "volume", "rm", f"{project}_database"], check=True)
