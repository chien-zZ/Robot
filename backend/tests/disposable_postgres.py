"""Disposable PostgreSQL fixture shared by the Node and Python suites."""
import json
import os
import secrets
import subprocess
from contextlib import contextmanager
from pathlib import Path
from time import monotonic, sleep
from uuid import uuid4

import psycopg
from alembic import command
from alembic.config import Config
from psycopg import sql
from psycopg.conninfo import make_conninfo
from sqlalchemy import URL, create_engine

ROOT = Path(__file__).resolve().parents[2]
WINDOWS_DESKTOP_PIPE = "npipe:////./pipe/dockerDesktopLinuxEngine"
WINDOWS_ENGINE_PIPE = "npipe:////./pipe/docker_engine"


def migrate(options, target="head"):
    engine = create_engine(URL.create("postgresql+psycopg", **options), hide_parameters=True)
    config = Config()
    config.set_main_option("script_location", (ROOT / "backend/console-db").as_posix().replace("%", "%%"))
    try:
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, target)
    finally:
        engine.dispose()


def docker(*args):
    return subprocess.run(["docker", *args], check=True, capture_output=True, encoding="utf-8", timeout=180).stdout.strip()


def docker_endpoint():
    """Resolve an accessible Windows endpoint before creating the disposable container."""
    if os.name != "nt":
        return ()
    probe = ("version", "--format", "{{.Server.Version}}")
    try:
        docker(*probe)
    except subprocess.CalledProcessError as exc:
        error = exc.stderr.casefold()
        if WINDOWS_DESKTOP_PIPE.casefold() not in error or "permission denied" not in error:
            raise
        endpoint = ("--host", WINDOWS_ENGINE_PIPE)
        docker(*endpoint, *probe)
        return endpoint
    return ()


def uri(opts):
    return make_conninfo(dbname=opts["database"], user=opts["username"], host=opts["host"],
                         port=opts["port"], password=opts["password"])


def wait_for_database(options):
    deadline = monotonic() + 45
    while monotonic() < deadline:
        try:
            with psycopg.connect(uri(options), connect_timeout=2) as db:
                db.execute("SELECT 1")
                return
        except psycopg.OperationalError:
            sleep(0.25)
    raise RuntimeError("Disposable PostgreSQL did not become ready")


@contextmanager
def test_cluster():
    from sys import path

    # Reuse the deployment image pin without reading deployment state.
    path.insert(0, str(ROOT / "scripts"))
    try:
        from setup_console import DATABASE_IMAGE
    finally:
        path.pop(0)
    name = f"echo-test-{uuid4().hex}"
    password = secrets.token_hex(24)
    created = False
    try:
        endpoint = docker_endpoint()
        docker(*endpoint, "create", "--name", name, "--tmpfs", "/var/lib/postgresql/data",
               "-e", f"POSTGRES_PASSWORD={password}", "-p", "127.0.0.1::5432", DATABASE_IMAGE)
        created = True
        docker(*endpoint, "start", name)
        port = int(docker(*endpoint, "port", name, "5432/tcp").rsplit(":", 1)[-1])
        options = dict(host="127.0.0.1", port=port, username="postgres", password=password, database="postgres")
        wait_for_database(options)
        with psycopg.connect(uri(options), autocommit=True) as db:
            db.execute("CREATE DATABASE echo_test_template")
        migrate({**options, "database": "echo_test_template"})
        yield options
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(f"Disposable PostgreSQL Docker command failed (exit {exc.returncode}): {exc.stderr}") from None
    finally:
        if created:
            docker(*endpoint, "rm", "-f", name)


@contextmanager
def isolated_database(cluster, template="echo_test_template"):
    name = f"echo_test_{uuid4().hex}"
    identifier = sql.Identifier(name)
    with psycopg.connect(uri(cluster), autocommit=True) as db:
        db.execute(sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(identifier, sql.Identifier(template)))
    try:
        yield {**cluster, "database": name}
    finally:
        with psycopg.connect(uri(cluster), autocommit=True) as db:
            db.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(identifier))


def node_options(options):
    return json.dumps({("user" if key == "username" else key): value for key, value in options.items()})


if __name__ == "__main__":
    import sys

    with test_cluster() as cluster:
        result = subprocess.run(sys.argv[1:], env={**os.environ, "ECHO_TEST_POSTGRES": node_options(cluster)}, check=False)
        raise SystemExit(result.returncode)
