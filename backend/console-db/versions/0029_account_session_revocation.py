"""End persistent web sessions atomically on account status transitions."""
from alembic import op

revision = "0029_account_session_revocation"
down_revision = "0028_session_policy"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE OR REPLACE FUNCTION revoke_account_web_sessions() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            DELETE FROM console_sessions WHERE account_id = NEW.id;
            RETURN NEW;
        END;
        $$;

        CREATE OR REPLACE TRIGGER console_account_status_sessions
            AFTER UPDATE OF status ON console_accounts
            FOR EACH ROW
            WHEN (NOT NEW.is_temporary AND OLD.status IS DISTINCT FROM NEW.status)
            EXECUTE FUNCTION revoke_account_web_sessions();
    """)


def downgrade():
    op.execute("""
        DROP TRIGGER console_account_status_sessions ON console_accounts;
        DROP FUNCTION revoke_account_web_sessions();
    """)
