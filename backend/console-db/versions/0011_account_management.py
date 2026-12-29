"""Account status, temporary credentials, and account audit events."""
from alembic import op

revision = "0011_account_management"
down_revision = "0010_workflow_storage"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE console_accounts
            ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
            ADD COLUMN must_change_password boolean NOT NULL DEFAULT false
    """)
    op.execute("""
        CREATE TABLE console_account_events (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            account_id uuid NOT NULL REFERENCES console_accounts (id),
            kind text NOT NULL CHECK (kind IN (
                'login_success', 'login_failed', 'role_changed', 'account_disabled', 'account_enabled', 'password_reset'
            )),
            occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            actor_email text,
            CHECK ((actor_email IS NULL) = (kind IN ('login_success', 'login_failed')))
        )
    """)
    op.execute("""
        CREATE INDEX console_account_event_history ON console_account_events (account_id, occurred_at DESC, id DESC)
    """)
    op.execute("""
        CREATE INDEX console_account_last_login ON console_account_events (account_id, occurred_at DESC)
        WHERE kind = 'login_success'
    """)


def downgrade():
    op.drop_table("console_account_events")
    op.drop_column("console_accounts", "must_change_password")
    op.drop_column("console_accounts", "status")
