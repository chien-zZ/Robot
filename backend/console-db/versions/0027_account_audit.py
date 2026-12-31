"""Record administrator-created accounts and observed role transitions."""
from alembic import op

revision = "0027_account_audit"
down_revision = "0026_mcp_account_profile"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE console_account_events
            ADD COLUMN IF NOT EXISTS from_role text,
            ADD COLUMN IF NOT EXISTS to_role text,
            DROP CONSTRAINT IF EXISTS console_account_events_kind_check,
            DROP CONSTRAINT IF EXISTS console_account_event_roles;
        ALTER TABLE console_account_events
            ADD CONSTRAINT console_account_events_kind_check CHECK (kind IN (
                'login_success', 'login_failed', 'role_changed', 'account_disabled', 'account_enabled',
                'password_reset', 'account_created'
            )),
            ADD CONSTRAINT console_account_event_roles CHECK ((
                (kind <> 'account_created' AND from_role IS NULL AND to_role IS NULL)
                OR (kind = 'account_created' AND from_role IS NULL AND to_role IN ('user', 'admin'))
                OR (kind = 'role_changed' AND from_role IN ('user', 'admin')
                    AND to_role IN ('user', 'admin') AND from_role <> to_role)
            ) IS TRUE)
    """)


def downgrade():
    op.execute("""
        LOCK TABLE console_account_events IN ACCESS EXCLUSIVE MODE;
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM console_account_events WHERE to_role IS NOT NULL) THEN
                RAISE EXCEPTION 'Account creation and role transition history must be preserved';
            END IF;
        END; $$;
        ALTER TABLE console_account_events
            DROP CONSTRAINT console_account_event_roles,
            DROP CONSTRAINT console_account_events_kind_check,
            DROP COLUMN from_role, DROP COLUMN to_role;
        ALTER TABLE console_account_events ADD CONSTRAINT console_account_events_kind_check CHECK (kind IN (
            'login_success', 'login_failed', 'role_changed', 'account_disabled', 'account_enabled', 'password_reset'
        ))
    """)
