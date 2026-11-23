from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy.exc import SQLAlchemyError

from .runs_store import (
    REVISION,
    SCHEMA,
    VERSION_TABLE,
    RunStoreUnavailable,
    require_revision,
    run_engine,
)


def migrate() -> None:
    engine = run_engine()
    config = Config()
    config.set_main_option(
        "script_location", str(Path(__file__).with_name("runs_migrations")).replace("%", "%%")
    )
    allowed = {(SCHEMA, VERSION_TABLE), (SCHEMA, "runs"), (SCHEMA, "run_steps")}
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("SELECT pg_advisory_xact_lock(71204351)")
            objects = set(
                connection.exec_driver_sql("""
                    SELECT n.nspname, c.relname
                    FROM pg_catalog.pg_class c
                    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                    WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
                      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
                    """).tuples()
            )
            objects.discard((SCHEMA, "test_run_guard"))
            if objects == allowed:
                require_revision(connection)
            elif objects:
                raise RunStoreUnavailable("Migration requires a dedicated workflow database")
            config.attributes["connection"] = connection
            command.upgrade(config, REVISION)
    finally:
        engine.dispose()


if __name__ == "__main__":
    try:
        migrate()
    except (RunStoreUnavailable, SQLAlchemyError):
        raise SystemExit(
            "Workflow migration failed. Check the dedicated PostgreSQL configuration and revision."
        ) from None
