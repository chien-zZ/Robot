import psycopg
import pytest

from disposable_postgres import isolated_database, migrate, uri


def test_mcp_catalog_and_call_invariants(pg_options):
    with psycopg.connect(uri(pg_options), autocommit=True) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0030_mcp_and_sessions",)
        server, enabled, revision, execution, cadence = db.execute("""
            INSERT INTO mcp_servers(name, endpoint) VALUES ('weather', 'https://weather.example.org/mcp')
            RETURNING id, enabled, revision, execution_revision, health_interval_seconds
        """).fetchone()
        assert (enabled, revision, execution, cadence) == (False, 1, 1, None)
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("UPDATE mcp_servers SET responsibility=%s WHERE id=%s", ["🌐" * 501, server])
        tool, state = db.execute("""
            INSERT INTO mcp_tools(server_id, remote_name, definition, fingerprint)
            VALUES (%s, 'lookup', '{}', 'fixture') RETURNING id, state
        """, [server]).fetchone()
        assert state == "off"
        assert db.execute("SELECT personal,risk FROM mcp_tools WHERE id=%s", [tool]).fetchone() == (False, None)
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("UPDATE mcp_tools SET state='approved',risk='R1',personal=true WHERE id=%s", [tool])
        db.execute("""UPDATE mcp_tools SET definition='{"writable":true,"readOnly":"blocked"}' WHERE id=%s""", [tool])
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("UPDATE mcp_tools SET state='approved',risk='R3',personal=true WHERE id=%s", [tool])
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("UPDATE mcp_tools SET state='approved',risk='R2' WHERE id=%s", [tool])
        db.execute("UPDATE mcp_tools SET state='approved',risk='R2',personal=true WHERE id=%s", [tool])
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("UPDATE mcp_servers SET auth_mode = 'bearer' WHERE id = %s", [server])
        with pytest.raises(psycopg.errors.CheckViolation):
            db.execute("INSERT INTO mcp_health(server_id, lease_id) VALUES (%s, gen_random_uuid())", [server])
        record = """
            INSERT INTO mcp_calls(server_id, tool_id, server_revision, kind, turn_id, call_key)
            VALUES (%s, %s, 1, 'tool', '0346130c-502e-4ab1-852a-9a08bd489cac', 'fixture')
        """
        db.execute(record, [server, tool])
        with pytest.raises(psycopg.errors.UniqueViolation):
            db.execute(record, [server, tool])
        assert db.execute("SELECT COUNT(*) FROM mcp_calls WHERE server_id = %s", [server]).fetchone() == (1,)


@pytest.mark.parametrize("source", ["0027_mcp_responsibility", "0029_account_session_revocation"])
def test_merge_preserves_existing_service_and_revokes_web_sessions(pg_cluster, source):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, source)
        with psycopg.connect(uri(options), autocommit=True) as db:
            assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(source,)]
            db.execute("INSERT INTO mcp_servers(name,endpoint) VALUES ('orders','https://orders.example.test/mcp')")
            owner = db.execute("""
                INSERT INTO console_accounts(email,password_hash) VALUES ('member@example.test','fixture') RETURNING id
            """).fetchone()[0]
            session = """
                INSERT INTO console_sessions(token_hash,account_id,credential_version,last_active_at,expires_at)
                SELECT %s,id,credential_version,now(),now()+interval '1 hour' FROM console_accounts WHERE id=%s
            """
            token = bytes(32)
            if source == "0027_mcp_responsibility":
                db.execute("UPDATE mcp_servers SET responsibility='查询订单', responsibility_stale=true")
                expected = ("查询订单", True, 720)
            else:
                db.execute("UPDATE mcp_servers SET oauth_hours=72")
                db.execute("UPDATE console_session_policy SET hours=24")
                db.execute(session, [token, owner])
                expected = ("", False, 72)
            migrate(options)
            migrate(options)
            assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [("0030_mcp_and_sessions",)]
            assert db.execute("SELECT responsibility,responsibility_stale,oauth_hours FROM mcp_servers").fetchall() == [expected]
            if source == "0027_mcp_responsibility":
                db.execute(session, [token, owner])
            else:
                assert db.execute("SELECT hours FROM console_session_policy").fetchall() == [(24,)]
            assert db.execute("SELECT token_hash,account_id FROM console_sessions").fetchall() == [(token, owner)]
            db.execute("UPDATE console_accounts SET status='disabled' WHERE id=%s", [owner])
            assert db.execute("SELECT count(*) FROM console_sessions").fetchone() == (0,)


def test_profile_upgrade_preserves_existing_grants_without_inventing_an_identity(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0025_knowledge_history")
        with psycopg.connect(uri(options), autocommit=True) as db:
            owner = db.execute("""
                INSERT INTO console_accounts(email,password_hash) VALUES ('user@example.test','hash') RETURNING id
            """).fetchone()[0]
            server = db.execute("""
                INSERT INTO mcp_servers(name,endpoint) VALUES ('items','https://items.example.test/mcp') RETURNING id
            """).fetchone()[0]
            before = db.execute("""
                INSERT INTO mcp_grants(account_id,server_id,secret,expires_at) VALUES (%s,%s,'sealed',now()+interval '1 hour')
                RETURNING account_id,server_id,grant_id,secret,expires_at
            """, [owner, server]).fetchone()
            migrate(options)
            migrate(options)
            assert db.execute("SELECT responsibility,responsibility_stale FROM mcp_servers").fetchone() == ("", False)
            assert db.execute("""
                SELECT account_id,server_id,grant_id,secret,expires_at,account_profile,access_expires_at,refresh_secret FROM mcp_grants
            """).fetchall() == [(*before, None, None, None)]
            assert db.execute("SELECT hours FROM console_session_policy").fetchall() == [(168,)]
            assert db.execute("SELECT oauth_hours FROM mcp_servers").fetchall() == [(720,)]
            assert db.execute("SELECT count(*) FROM console_sessions").fetchone() == (0,)
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE console_session_policy SET hours=1")
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE mcp_servers SET oauth_hours=721")


def test_upgrade_inherits_three_and_keeps_existing_overrides(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0020_web_progress")
        with psycopg.connect(uri(options), autocommit=True) as db:
            db.execute("""
                INSERT INTO mcp_servers(name,endpoint,calls_per_turn,daily_limit,enabled) VALUES
                    ('exa','https://exa.example.test/mcp',1,24,false),
                    ('weather','https://weather.example.test/mcp',3,40,true),
                    ('other','https://other.example.test/mcp',2,42,true)
            """)
            db.execute("""
                INSERT INTO mcp_tools(server_id,remote_name,definition,fingerprint,state)
                SELECT id,'forecast','{"readOnly":"declared"}','fixture','approved' FROM mcp_servers WHERE name='weather'
            """)
            db.execute("""UPDATE console_model SET settings=settings || '{"systemPrompt":"fixture"}'::jsonb,revision=7""")
            migrate(options)
            migrate(options)
            assert db.execute("""
                SELECT name,calls_per_turn,consecutive_failures,daily_limit,enabled,revision FROM mcp_servers ORDER BY name
            """).fetchall() == [
                ("exa", 1, None, 24, False, 1),
                ("other", 2, None, 42, True, 1),
                ("weather", None, None, 40, True, 2),
            ]
            assert db.execute("SELECT state,fingerprint FROM mcp_tools").fetchall() == [("approved", "fixture")]
            assert db.execute("SELECT settings->>'systemPrompt',revision FROM console_model").fetchone() == ("fixture", 7)
