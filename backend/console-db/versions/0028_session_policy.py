"""Persist web sessions and separate OAuth grant and provider lifetimes."""
from alembic import op

revision = "0028_session_policy"
down_revision = "0027_account_audit"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE IF NOT EXISTS console_session_policy (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            hours integer NOT NULL DEFAULT 168 CHECK (hours IN (24,72,168,336,720))
        );
        INSERT INTO console_session_policy DEFAULT VALUES ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS console_sessions (
            token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
            account_id uuid NOT NULL REFERENCES console_accounts(id) ON DELETE CASCADE,
            credential_version integer NOT NULL,
            last_active_at timestamptz NOT NULL,
            expires_at timestamptz NOT NULL
        );
        CREATE INDEX IF NOT EXISTS console_sessions_owner ON console_sessions(account_id, credential_version);
        ALTER TABLE console_account_events DROP CONSTRAINT IF EXISTS console_account_events_kind_check;
        ALTER TABLE console_account_events ADD CONSTRAINT console_account_events_kind_check CHECK (kind IN (
            'login_success', 'login_failed', 'role_changed', 'account_disabled', 'account_enabled',
            'password_reset', 'account_created', 'sessions_revoked'
        ));
        ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth_hours integer NOT NULL DEFAULT 720
            CHECK (oauth_hours IN (24,72,168,336,720));
        ALTER TABLE mcp_grants ADD COLUMN IF NOT EXISTS access_expires_at timestamptz,
            ADD COLUMN IF NOT EXISTS refresh_secret text;
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM console_sessions)
                OR EXISTS (SELECT 1 FROM console_session_policy WHERE hours<>168)
                OR EXISTS (SELECT 1 FROM console_account_events WHERE kind='sessions_revoked')
                OR EXISTS (SELECT 1 FROM mcp_servers WHERE oauth_hours<>720)
                OR EXISTS (SELECT 1 FROM mcp_grants WHERE access_expires_at IS NOT NULL OR refresh_secret IS NOT NULL) THEN
                RAISE EXCEPTION 'Preserve session policy, sessions, audit history and OAuth grants';
            END IF;
        END; $$;
        ALTER TABLE mcp_grants DROP COLUMN refresh_secret, DROP COLUMN access_expires_at;
        ALTER TABLE mcp_servers DROP COLUMN oauth_hours;
        ALTER TABLE console_account_events DROP CONSTRAINT console_account_events_kind_check;
        ALTER TABLE console_account_events ADD CONSTRAINT console_account_events_kind_check CHECK (kind IN (
            'login_success', 'login_failed', 'role_changed', 'account_disabled', 'account_enabled',
            'password_reset', 'account_created'
        ));
        DROP TABLE console_sessions, console_session_policy;
    """)
