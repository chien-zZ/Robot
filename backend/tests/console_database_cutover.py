"""Run with the console venv against a disposable Docker PostgreSQL 16 project."""
import json
import shutil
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


def fixture(state, project, port):
    setup.STATE = state
    setup.PROJECT = project
    setup.DATABASE_VOLUME = f"{project}_database"
    import setup_console_database as cutover

    cutover.STATE, cutover.PROJECT, cutover.DATABASE_VOLUME = state, project, setup.DATABASE_VOLUME
    cutover.COMPOSE = ("compose", "-p", project, "-f", str(state / "compose.json"))
    canonical = setup.database_name()
    settings = state / "settings.json"
    original_prepare = setup.prepare

    def prepare_fixture():
        original_prepare()
        config = json.loads(settings.read_text(encoding="utf-8"))
        config["databasePort"] = port
        setup.save(settings, config)
        setup.write_compose(config)

    cutover.prepare = prepare_fixture
    return cutover, canonical, settings


def scenario(state, project, port):
    cutover, canonical, settings = fixture(state, project, port)
    legacy = cutover.LEGACY_DATABASE
    compose = state / "compose.json"

    def refuse(message):
        rejected(message, cutover.deploy_database)

    def archives():
        return sorted((state / "backups").glob("*.dump"))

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
        rejected("其他 PostgreSQL 集群",
                 lambda: cutover.reconcile_database(admin, canonical, "wrong", lambda _oid: None, False))
        print("PASS wrong-cluster rejection")
        with psycopg.connect(dbname=legacy, **options) as active:
            refuse("仍有连接")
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
        refuse("名称状态不符合预期")
        assert admin.execute("SELECT datname FROM pg_database WHERE oid = %s", (oid,)).fetchone() == (canonical,)
        admin.execute(f"DROP DATABASE {legacy}")
        admin.execute(f"ALTER DATABASE {canonical} RENAME TO parked_fixture")
        refuse("名称状态不符合预期")
        assert admin.execute("SELECT datname FROM pg_database WHERE oid = %s", (oid,)).fetchone() == ("parked_fixture",)
        print("PASS both database names and neither database name are rejected")
        admin.execute(f"ALTER DATABASE parked_fixture RENAME TO {legacy}")
        upgrade_scenario(state, canonical, options, oid)
    missing_volume(cutover, project, refuse)


def rejected(message, action):
    try:
        action()
    except SystemExit as error:
        assert message in str(error), error
    else:
        raise AssertionError(f"Expected rejection: {message}")


def upgrade_scenario(state, canonical, options, oid):
    from alembic.config import Config
    from setup_console_upgrade import startup_lock, upgrade_console
    import setup_console_database as database

    scripts = ROOT / "backend/console-db"
    config = Config(str(scripts / "alembic.ini"))
    versions = state / "test-versions"
    versions.mkdir()
    config.set_main_option("path_separator", "os")
    config.set_main_option("version_locations", str(versions))
    unowned = state / "backups" / "manual.dump"
    unowned.write_bytes(b"operator backup")
    legacy_archives = [path for path in unowned.parent.glob("qq_console-*.dump")]

    def upgrade():
        upgrade_console(config=config)

    def stage(revision):
        shutil.copyfile(scripts / "versions" / f"{revision}.py", versions / f"{revision}.py")

    def archives():
        return {f.stem: (f.stat().st_mtime_ns, f.read_bytes()) for f in managed.glob("*.dump") if f.is_file()}

    def revision():
        with psycopg.connect(dbname=canonical, **options) as target:
            row = target.execute("SELECT version_num FROM alembic_version").fetchone()
            assert target.execute("SELECT oid FROM pg_database WHERE datname = current_database()").fetchone() == (oid,)
            present = target.execute("SELECT to_regclass('upgrade_fixture') IS NOT NULL").fetchone()[0]
            assert present == (row[0] == "fixture_next")
            return row[0]

    first, second, third = "0001_console", "0002_console_accounts", "0003_console_smtp"
    stage(first)
    for lock in ("start.lock", "database.upgrade.lock"):
        with startup_lock(state, lock):
            rejected("另一个启动", upgrade)
    upgrade()
    managed, = unowned.parent.glob("managed-*")
    old = archives()
    assert revision() == first and set(old) == {"base", first}
    upgrade()
    assert archives() == old
    (managed / f"{first}.dump").unlink()
    upgrade()
    seeded = archives()
    assert set(seeded) == {"base", first}
    upgrade()
    assert archives() == seeded
    print("PASS shared workflow renames legacy database, migrates base and seeds a missing archive exactly once")

    stage(second)
    with psycopg.connect(dbname=canonical, **options) as writer:
        writer.execute("INSERT INTO preserved VALUES ('changed before upgrade')")
        rejected("仍有其他连接", upgrade)
        assert archives() == seeded and revision() == first
    upgrade()
    assert revision() == second and set(archives()) == {"base", first, second}
    with (managed / f"{first}.dump").open("rb") as archive:
        sql = database.docker("exec", "-i", database.verify_container(required=True), "pg_restore", "--file=-",
                              stdin=archive, stdout=subprocess.PIPE).stdout
    assert b"changed before upgrade" in sql
    print("PASS active writers block pending migration and a fresh source backup captures changed data")

    stage(third)
    upgrade()
    before = archives()
    assert revision() == third and set(before) == {first, second, third}
    upgrade()
    assert archives() == before
    print("PASS real checkout migrations reach head and prune base after three newer revisions are protected")
    fourth = "0004_account_workspace"
    stage(fourth)
    upgrade()
    assert revision() == fourth and set(archives()) == {second, third, fourth}
    vector = upgrade_vector(stage, upgrade, database, managed, canonical, options)
    assert revision() == vector and set(archives()) == {third, fourth, vector}
    test_failures(upgrade, rejected, revision, archives, versions, managed, archives(), vector, fourth)
    assert unowned.read_bytes() == b"operator backup" and all(path.is_file() for path in legacy_archives)
    print("PASS operator and legacy archives remain outside managed retention")


def upgrade_vector(stage, upgrade, database, managed, canonical, options):
    vector = "0005_console_vector"
    stage(vector)
    with psycopg.connect(dbname=canonical, **options) as target:
        assert target.execute("SELECT to_regtype('vector') IS NULL").fetchone() == (True,)
    upgrade()

    def check_vector(name):
        with psycopg.connect(dbname=name, **options) as target:
            assert target.execute("SELECT '[1,2,3]'::vector <-> '[1,2,3]'::vector").fetchone() == (0,)
            assert target.execute("SELECT payload FROM preserved WHERE payload = 'seeded'").fetchone() == ("seeded",)

    check_vector(canonical)
    archive_path = managed / f"{vector}.dump"
    restored = "vector_restore_fixture"
    with psycopg.connect(dbname="postgres", **options) as admin:
        admin.execute(f"CREATE DATABASE {restored} TEMPLATE template0")
        try:
            with archive_path.open("rb") as archive:
                database.docker("exec", "-i", database.verify_container(required=True), "pg_restore", "--exit-on-error",
                                "-U", "postgres", "-d", restored, stdin=archive)
            check_vector(restored)
        finally:
            admin.execute(f"DROP DATABASE {restored}")
    print("PASS vector migration and restored head archive both support vector distance and preserve seeded data")
    return vector


def test_failures(upgrade, rejected, revision, archives, versions, managed, before, source, parent):
    fixture = versions / "fixture_extension.py"
    target = "fixture_next"
    prefix = (f"from alembic import op\nfrom pathlib import Path\nrevision = {target!r}\n"
              f"down_revision = {source!r}\n\ndef upgrade():\n"
              "    op.execute('CREATE TABLE upgrade_fixture (id integer)')\n")
    fixture.write_text(prefix + "    op.execute('SELECT 1/0')\n", encoding="utf-8")
    rejected("数据库迁移或备份失败", upgrade)
    assert revision() == source and set(archives()) == set(before)
    print("PASS migration failure rolls back DDL and leaves every protected revision allocated")
    blocked_path = managed / f"{target}.dump"
    fixture.write_text(prefix + f"    Path({str(blocked_path)!r}).mkdir()\n", encoding="utf-8")
    rejected("备份路径类型不安全", upgrade)
    assert revision() == target and set(archives()) == set(before)
    blocked_path.rmdir()
    upgrade()
    after = archives()
    assert set(after) == {parent, source, target}
    unowned = managed / "0001_console.dump"
    unowned.write_bytes(b"unmanaged file occupying a former slot")
    after = archives()
    upgrade()
    assert archives() == after
    print("PASS target backup failure skips pruning and retry protects the live target before pruning")


def missing_volume(cutover, project, rejected):
    missing = f"{project}_missing"
    compose = cutover.STATE / "compose.json"
    original = compose.read_bytes()
    deployed = json.loads(original)
    deployed["volumes"]["database"] = {"external": True, "name": missing}
    setup.save(compose, deployed)
    try:
        rejected("缺少数据库卷")
        assert missing not in cutover.text("volume", "ls", "-q").splitlines()
    finally:
        compose.write_bytes(original)
    print("PASS missing volume is never recreated for existing settings")


def consolidated(state, project, port):
    from setup_console_upgrade import upgrade_console

    database, canonical, settings = fixture(state, project, port)
    upgrade_console()
    password = json.loads(settings.read_text(encoding="utf-8"))["databasePassword"]
    options = dict(host="127.0.0.1", port=port, user="postgres", password=password, autocommit=True)
    head = "0026_mcp_account_profile"
    archive, = (state / "backups").glob(f"managed-*/{head}.dump")
    stamp = archive.stat().st_mtime_ns
    with psycopg.connect(dbname=canonical, **options) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(head,)]
        assert db.execute("SELECT '[1,0]'::vector <=> '[0,1]'::vector").fetchone() == (1,)
    print("PASS empty managed instance initializes one Alembic head and can compute cosine distance")
    upgrade_console()
    assert archive.stat().st_mtime_ns == stamp
    with psycopg.connect(dbname=canonical, **options) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(head,)]
        assert db.execute("SELECT '[1,0]'::vector <=> '[0,1]'::vector").fetchone() == (1,)
        seed_consolidated(db)
    print("PASS repeated managed initialization preserves the same head and validated archive")
    container = database.verify_container(required=True)
    archive = state / "synthetic.dump"
    database.backup(container, canonical, archive)
    with psycopg.connect(dbname="postgres", **options) as admin:
        admin.execute("CREATE DATABASE consolidated_restore_fixture TEMPLATE template0")
    with archive.open("rb") as stream:
        database.docker("exec", "-i", container, "pg_restore", "--exit-on-error", "-U", "postgres",
                        "-d", "consolidated_restore_fixture", stdin=stream)
    with psycopg.connect(dbname="consolidated_restore_fixture", **options) as restored:
        check_restored(restored, head)
    print("PASS one private archive restores chat, channels, trace events, knowledge vectors and workflow records")
    subprocess.run(["node", str(ROOT / "backend/tests/console-runtime-smoke.mjs"), str(state)],
                   check=True, timeout=120, cwd=ROOT)


def seed_consolidated(db):
    db.execute("""
        INSERT INTO console_robots VALUES ('qq-fixture','synthetic-qq',true);
        INSERT INTO wx_progress VALUES ('synthetic-wx',42,0);
        INSERT INTO conversation_turns(window_key,question,reply) VALUES ('synthetic','fixture question','fixture answer');
        INSERT INTO private_reminders(code,slot,platform,account,chat,text,due)
            VALUES ('fixture','web','web','fixture','fixture','fixture reminder',1);
        INSERT INTO trace(id,started,platform,slot) VALUES ('fixture',1,'web','web');
        INSERT INTO event(id,trace_id,at,stage,status,detail,body_status)
            VALUES ('event','fixture',1,'model.response','ok','{}','stored');
        INSERT INTO body VALUES ('event','private diagnostic fixture',26);
        INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
            VALUES ('doc','workspace','alice','workspace','','policy.md','fixture','synthetic');
        INSERT INTO chunks(document_id,ordinal,text,terms) VALUES ('doc',1,'fixture policy',ARRAY['fixture']);
        INSERT INTO chunk_embeddings SELECT id,'embedding',2,'[1,0]'::vector FROM chunks WHERE document_id='doc';
        INSERT INTO runs(id,workspace,principal,request,status)
            VALUES ('fixture','workspace','alice','fixture workflow','completed');
        INSERT INTO travel_sandbox_tickets(operation_key,number,workspace,subject,digest)
            VALUES ('fixture','TRV-fixture','workspace','alice','fixture');
    """)


def check_restored(db, head):
    assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(head,)]
    checks = {
        "SELECT account FROM console_robots": "synthetic-qq",
        "SELECT cursor FROM wx_progress": 42,
        "SELECT reply FROM conversation_turns": "fixture answer",
        "SELECT text FROM private_reminders": "fixture reminder",
        "SELECT stage FROM event": "model.response",
        "SELECT count(*) FROM body": 0,
        "SELECT vector <=> '[0,1]'::vector FROM chunk_embeddings": 1,
        "SELECT text FROM chunks WHERE terms @> ARRAY['fixture']": "fixture policy",
        "SELECT status FROM runs WHERE principal='alice'": "completed",
        "SELECT number FROM travel_sandbox_tickets": "TRV-fixture",
    }
    for statement, expected in checks.items():
        assert db.execute(statement).fetchall() == [(expected,)]


def run_disposable(action):
    project = f"cutover-test-{uuid.uuid4().hex}"
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    scratch = ROOT / "tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=project, dir=scratch) as directory:
        state = Path(directory)
        try:
            action(state, project, port)
        finally:
            if (state / "compose.json").exists():
                subprocess.run(["docker", "compose", "-p", project, "-f", str(state / "compose.json"), "down"], check=True)
            volumes = subprocess.check_output(["docker", "volume", "ls", "-q"], text=True).splitlines()
            if f"{project}_database" in volumes:
                subprocess.run(["docker", "volume", "rm", f"{project}_database"], check=True)


if __name__ == "__main__":
    run_disposable(scenario)
    run_disposable(consolidated)
