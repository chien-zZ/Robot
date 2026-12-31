import psycopg
import pytest

from disposable_postgres import isolated_database, migrate, uri


def test_account_audit_preserves_legacy_roles_and_checks_new_events(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0026_mcp_account_profile")
        with psycopg.connect(uri(options), autocommit=True) as db:
            account = db.execute("""
                INSERT INTO console_accounts(email,password_hash) VALUES ('member@example.test','fixture') RETURNING id
            """).fetchone()[0]
            event = db.execute("""
                INSERT INTO console_account_events(account_id,kind,actor_email)
                VALUES (%s,'role_changed','operator@example.test') RETURNING id
            """, [account]).fetchone()[0]
            migrate(options)
            migrate(options)
            assert db.execute("SELECT id,from_role,to_role FROM console_account_events").fetchall() == [(event, None, None)]
            for kind, old, new in [("account_created", None, None), ("role_changed", "user", "user"), ("password_reset", None, "admin")]:
                with pytest.raises(psycopg.errors.CheckViolation):
                    db.execute("""
                        INSERT INTO console_account_events(account_id,kind,actor_email,from_role,to_role)
                        VALUES (%s,%s,'operator@example.test',%s,%s)
                    """, [account, kind, old, new])
