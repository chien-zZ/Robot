import psycopg
import pytest

from disposable_postgres import isolated_database, migrate, uri


def test_temporary_access_upgrade_is_replayable_and_keeps_accounts_and_chat(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0022_web_tasks")
        with psycopg.connect(uri(options), autocommit=True) as db:
            admin = db.execute("""
                INSERT INTO console_accounts(email,password_hash,role) VALUES ('issuer@example.test','hash','admin') RETURNING id
            """).fetchone()[0]
            db.execute("INSERT INTO web_threads(account_id,id) VALUES (%s,'legacy')", [str(admin)])
            db.execute("INSERT INTO trace(id,started,platform,slot) VALUES ('old',1,'web','web')")
            migrate(options)
            migrate(options)
            assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0029_account_session_revocation",)
            assert db.execute("SELECT id,email,password_hash,role,is_temporary FROM console_accounts").fetchone() == (
                admin, "issuer@example.test", "hash", "admin", False,
            )
            assert db.execute("SELECT account_id,id FROM web_threads").fetchone() == (str(admin), "legacy")
            assert db.execute("SELECT id,web_account_id FROM trace").fetchone() == ("old", None)
            visitor = db.execute("INSERT INTO console_accounts(is_temporary) VALUES (true) RETURNING id").fetchone()[0]
            assert db.execute("SELECT role,email,password_hash FROM console_accounts WHERE id=%s", [visitor]).fetchone() == (
                "user", None, None,
            )
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE console_accounts SET role='admin' WHERE id=%s", [visitor])
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE console_accounts SET password_hash='hash' WHERE id=%s", [visitor])
            db.execute("""
                INSERT INTO temporary_passes(account_id,issuer_id,name,note,role,activation,duration_hours,
                    created_at,activation_deadline,lookup,secret,suffix)
                VALUES (%s,%s,'Visitor','','user','first_login',6,now(),now()+interval '7 days',decode('aa','hex'),'sealed','1234')
            """, [visitor, admin])
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE temporary_passes SET activated_at=now() WHERE account_id=%s", [visitor])
            with pytest.raises(psycopg.errors.UniqueViolation):
                db.execute("""
                    INSERT INTO temporary_passes(account_id,issuer_id,name,note,role,activation,duration_hours,
                        created_at,activation_deadline,lookup,secret,suffix)
                    VALUES (%s,%s,'Visitor','','user','first_login',6,now(),now()+interval '7 days',decode('bb','hex'),'sealed','5678')
                """, [visitor, admin])
