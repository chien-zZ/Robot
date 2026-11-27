import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine
from sqlalchemy.engine import URL

REVISION = "kb_0006"
SECTION_REVISION = "kb_0005"
EMBEDDING_REVISION = "kb_0004"
LIBRARY_REVISION = "kb_0003"
VECTOR_REVISION = "kb_0002"
LEGACY_REVISION = "kb_0001"
KB_TABLES = {
    "alembic_version",
    "documents",
    "chunks",
    "chunk_index",
    "chunk_index_config",
    "chunk_index_content",
    "chunk_index_data",
    "chunk_index_docsize",
    "chunk_index_idx",
}


@contextmanager
def connect(path: Path, *, readonly: bool = False) -> Iterator[sqlite3.Connection]:
    # mode=rw prevents a mistyped serving path from creating an empty database.
    mode = "ro" if readonly else "rw"
    with closing(sqlite3.connect(path.resolve().as_uri() + f"?mode={mode}", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        with db:
            yield db


def require_current(path: Path) -> None:
    with connect(path, readonly=True) as db:
        db.execute("BEGIN")
        check_revision(db)
        # Exercise MATCH and check that each chunk has both index rows.
        db.execute(
            "SELECT rowid FROM chunk_index WHERE chunk_index MATCH ? LIMIT 1",
            ('"kb_readiness_probe"',),
        ).fetchone()
        indexed = db.execute("""
            SELECT (SELECT count(*) FROM chunks),
                   (SELECT count(*) FROM chunk_index),
                   (SELECT count(*) FROM chunk_vectors),
                   (SELECT count(*) FROM chunks c
                    JOIN chunk_index i ON i.rowid = c.id
                    JOIN chunk_vectors v ON v.chunk_id = c.id)
        """).fetchone()
        if len(set(indexed)) != 1:
            raise RuntimeError("Knowledge-base indexes are incomplete")
        # 新索引允许分批补建，探针只检查本地表可读及引用完整。
        if db.execute("PRAGMA foreign_key_check(chunk_embeddings)").fetchone():
            raise RuntimeError("Knowledge-base embedding index contains orphaned rows")


def check_revision(db: sqlite3.Connection) -> None:
    versions = db.execute("SELECT version_num FROM alembic_version").fetchall()
    if [row[0] for row in versions] != [REVISION]:
        raise RuntimeError("Apply knowledge-base migrations before starting the service")


@contextmanager
def write_transaction(path: Path) -> Iterator[sqlite3.Connection]:
    with connect(path) as db:
        db.execute("BEGIN IMMEDIATE")
        check_revision(db)
        yield db


def migrate(path: Path) -> None:
    engine = create_engine(URL.create("sqlite", database=str(path.resolve())))
    config = Config()
    config.set_main_option(
        "script_location", str(Path(__file__).with_name("migrations")).replace("%", "%%")
    )
    try:
        with engine.begin() as connection:
            # SQLite's legacy transaction mode does not begin a transaction for DDL.
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            objects = dict(
                connection.exec_driver_sql(
                    "SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'"
                ).all()
            )
            if objects:
                tables = {name for name, kind in objects.items() if kind == "table"}
                for revision, expected in (
                    (LEGACY_REVISION, KB_TABLES),
                    (VECTOR_REVISION, KB_TABLES | {"chunk_vectors"}),
                    (LIBRARY_REVISION, KB_TABLES | {"chunk_vectors", "folders"}),
                    (
                        EMBEDDING_REVISION,
                        KB_TABLES | {"chunk_vectors", "folders", "chunk_embeddings"},
                    ),
                    (SECTION_REVISION, KB_TABLES | {"chunk_vectors", "folders", "chunk_embeddings"}),
                    (REVISION, KB_TABLES | {"chunk_vectors", "folders", "chunk_embeddings", "trace_cleanup"}),
                ):
                    if tables == expected and connection.exec_driver_sql(
                        "SELECT version_num FROM alembic_version"
                    ).all() == [(revision,)]:
                        break
                else:
                    raise RuntimeError("Migration requires a dedicated knowledge-base database")
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
    finally:
        engine.dispose()
