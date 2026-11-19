import json
from pathlib import Path

from alembic import context
from sqlalchemy import URL, create_engine

settings = json.loads((Path(__file__).resolve().parents[2] / ".qq-console/settings.json").read_text(encoding="utf-8"))
url = URL.create("postgresql+psycopg", username="postgres", password=settings["databasePassword"],
                 host="127.0.0.1", port=settings["databasePort"], database="qq_console")
with create_engine(url).connect() as connection:
    context.configure(connection=connection)
    with context.begin_transaction():
        context.run_migrations()
