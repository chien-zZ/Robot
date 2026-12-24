"""Store interview passes, private identities, and access history."""

from alembic import op

revision = "0023_temporary_access"
down_revision = "0022_web_tasks"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE console_accounts ADD COLUMN is_temporary boolean NOT NULL DEFAULT false,
            ALTER COLUMN email DROP NOT NULL, ALTER COLUMN password_hash DROP NOT NULL,
            ADD CONSTRAINT console_accounts_identity_kind CHECK (
                (is_temporary AND email IS NULL AND password_hash IS NULL AND role='user'
                    AND NOT must_change_password AND email_verified_at IS NULL)
                OR (NOT is_temporary AND email IS NOT NULL AND password_hash IS NOT NULL)
            );
        CREATE TABLE temporary_passes (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            account_id uuid NOT NULL UNIQUE REFERENCES console_accounts(id),
            issuer_id uuid NOT NULL REFERENCES console_accounts(id),
            name text NOT NULL, note text NOT NULL,
            role text NOT NULL CHECK (role IN ('user','demo_admin')),
            activation text NOT NULL CHECK (activation IN ('immediate','first_login')),
            duration_hours bigint NOT NULL CHECK (duration_hours > 0),
            created_at timestamptz NOT NULL,
            activation_deadline timestamptz NOT NULL,
            activated_at timestamptz, expires_at timestamptz,
            revoked_at timestamptz, deleted_at timestamptz,
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            lookup bytea UNIQUE, secret text, suffix text NOT NULL,
            CHECK ((activated_at IS NULL AND expires_at IS NULL)
                OR (activated_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > activated_at)),
            CHECK ((deleted_at IS NULL AND lookup IS NOT NULL AND secret IS NOT NULL)
                OR (deleted_at IS NOT NULL AND lookup IS NULL AND secret IS NULL))
        );
        CREATE INDEX temporary_passes_list ON temporary_passes(created_at DESC,id DESC) WHERE deleted_at IS NULL;
        CREATE TABLE temporary_pass_sessions (
            id uuid PRIMARY KEY,
            pass_id uuid NOT NULL REFERENCES temporary_passes(id),
            login_at timestamptz NOT NULL,
            session_deadline timestamptz NOT NULL,
            expires_at timestamptz NOT NULL,
            last_active_at timestamptz NOT NULL,
            ended_at timestamptz, end_reason text,
            device text NOT NULL, ip inet,
            CHECK ((ended_at IS NULL) = (end_reason IS NULL))
        );
        CREATE INDEX temporary_pass_session_history ON temporary_pass_sessions(pass_id,login_at DESC,id DESC);
        CREATE TABLE temporary_pass_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            pass_id uuid NOT NULL REFERENCES temporary_passes(id),
            occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            kind text NOT NULL,
            actor_id uuid REFERENCES console_accounts(id),
            session_id uuid REFERENCES temporary_pass_sessions(id),
            detail jsonb NOT NULL DEFAULT '{}'
        );
        CREATE INDEX temporary_pass_event_history ON temporary_pass_events(pass_id,occurred_at DESC,id DESC);
        ALTER TABLE trace ADD COLUMN web_account_id uuid REFERENCES console_accounts(id);
        CREATE INDEX trace_web_account ON trace(web_account_id,started DESC,id DESC) WHERE web_account_id IS NOT NULL;
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM temporary_passes) THEN
                RAISE EXCEPTION 'Temporary pass identities and audit history must be preserved';
            END IF;
        END; $$;
        ALTER TABLE trace DROP COLUMN web_account_id;
        DROP TABLE temporary_pass_events, temporary_pass_sessions, temporary_passes;
        ALTER TABLE console_accounts DROP CONSTRAINT console_accounts_identity_kind,
            DROP COLUMN is_temporary, ALTER COLUMN email SET NOT NULL, ALTER COLUMN password_hash SET NOT NULL;
    """)
