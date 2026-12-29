import psycopg
import pytest

from disposable_postgres import isolated_database, migrate, uri


def test_web_task_storage_preserves_existing_threads(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0021_tool_policy")
        with psycopg.connect(uri(options), autocommit=True) as db:
            db.execute("INSERT INTO web_threads(account_id,id) VALUES ('owner','thread'),('other','thread')")
            db.execute("""
                INSERT INTO web_requests(account_id,id,thread_id,question,status,created_at,updated_at)
                VALUES ('owner','event','thread','goal','completed','old','old')
            """)
            migrate(options)
            migrate(options)
            assert db.execute("SELECT question FROM web_requests").fetchone() == ("goal",)
            task = db.execute("""
                INSERT INTO web_tasks(id,account_id,thread_id,origin_id,goal,intent,graph,budget,state)
                VALUES (gen_random_uuid(),'owner','thread','event','goal','execute','{}','{}','paused') RETURNING id
            """).fetchone()[0]
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE web_tasks SET state='running' WHERE id=%s", [task])
            with pytest.raises(psycopg.errors.ForeignKeyViolation):
                db.execute("UPDATE web_tasks SET account_id='other' WHERE id=%s", [task])
            db.execute("DELETE FROM web_threads WHERE account_id='owner' AND id='thread'")
            assert db.execute("SELECT count(*) FROM web_tasks").fetchone() == (0,)
