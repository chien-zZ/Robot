import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import psycopg
from psycopg import IsolationLevel
from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row

KNOWLEDGE_REVISIONS = {
    "0009_knowledge_storage", "0010_workflow_storage", "0011_account_management", "0012_travel_bindings", "0013_travel_tasks",
    "0014_travel_resume",
    "0015_travel_review",
    "0016_travel_revision",
    "0017_web_travel_intent",
    "0018_web_travel_continuation",
    "0019_mcp",
    "0020_web_progress",
    "0021_tool_policy",
    "0022_web_tasks",
    "0023_temporary_access",
    "0024_mcp_actions",
    "0025_knowledge_history",
    "0026_mcp_account_profile",
    "0027_mcp_responsibility",
    "0027_account_audit",
    "0028_session_policy",
    "0029_account_session_revocation",
    "0030_mcp_and_sessions",
}
WRITE_LOCK_SQL = "SELECT pg_advisory_xact_lock(4411084)"

Row = dict[str, Any]
Connection = psycopg.Connection[Row]


def configured_database() -> str:
    options = os.getenv("MYPROJECT_KB_DATABASE_OPTIONS")
    if options:
        return make_conninfo(**json.loads(options))
    root = Path(__file__).resolve().parents[4]
    directory = Path(os.environ.get("ECHO_CONSOLE_DIR", root / ".echo-console"))
    if not directory.is_absolute():
        raise ValueError("ECHO_CONSOLE_DIR 必须是配置目录的绝对路径。")
    settings = json.loads((directory / "settings.json").read_text(encoding="utf-8"))
    name = json.loads((root / "backend/console-db/database-name.json").read_text(encoding="utf-8"))
    return make_conninfo(dbname=name, host="127.0.0.1", port=settings["databasePort"],
                         user="postgres", password=settings["databasePassword"])


@contextmanager
def connect(database: str, *, readonly: bool = False) -> Iterator[Connection]:
    if not database:
        raise RuntimeError("Configure the managed PostgreSQL database")
    with psycopg.connect(database, connect_timeout=3, row_factory=dict_row) as db:
        if readonly:
            db.read_only = True
            db.isolation_level = IsolationLevel.REPEATABLE_READ
        yield db


def require_current(database: str) -> None:
    with connect(database, readonly=True) as db:
        check_revision(db)
        db.execute("SELECT '[1,0]'::vector <=> '[1,0]'::vector")
        db.execute("SELECT terms FROM chunks LIMIT 0")
        db.execute("SELECT vector FROM chunk_embeddings LIMIT 0")
        index = db.execute("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('chunk_terms')").fetchone()
        if not index or not index["indisvalid"]:
            raise RuntimeError("The knowledge lexical index is unavailable")


def check_revision(db: Connection) -> None:
    versions = db.execute("SELECT version_num FROM alembic_version").fetchall()
    if len(versions) != 1 or versions[0]["version_num"] not in KNOWLEDGE_REVISIONS:
        raise RuntimeError("Apply the managed database migrations")


@contextmanager
def write_transaction(database: str) -> Iterator[Connection]:
    with connect(database) as db:
        # Serialize mutations across ingest, folder edits and embedding backfill.
        db.execute(WRITE_LOCK_SQL)
        check_revision(db)
        yield db
