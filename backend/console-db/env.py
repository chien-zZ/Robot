import json
from pathlib import Path

from alembic import context
from sqlalchemy import URL, create_engine


def migrate(connection):
    context.configure(connection=connection)
    with context.begin_transaction():
        context.run_migrations()


connection = context.config.attributes.get("connection")
if connection is not None:
    migrate(connection)
else:
    database = json.loads(Path(__file__).with_name("database-name.json").read_text(encoding="utf-8"))
    settings = json.loads((Path(__file__).resolve().parents[2] / ".qq-console/settings.json").read_text(encoding="utf-8"))
    url = URL.create("postgresql+psycopg", username="postgres", password=settings["databasePassword"],
                     host="127.0.0.1", port=settings["databasePort"], database=database)
    with create_engine(url).connect() as connection:
        migrate(connection)
