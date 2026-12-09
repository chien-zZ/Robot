"""Self-service account profiles and credential revocation."""
from alembic import op

revision = "0004_account_workspace"
down_revision = "0003_console_smtp"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE console_accounts
            ADD COLUMN display_name text CHECK (char_length(display_name) BETWEEN 1 AND 60),
            ADD COLUMN avatar bytea,
            ADD COLUMN avatar_version uuid,
            ADD COLUMN credential_version integer NOT NULL DEFAULT 0,
            ADD CHECK ((avatar IS NULL) = (avatar_version IS NULL))
    """)


def downgrade():
    for column in ("display_name", "avatar", "avatar_version", "credential_version"):
        op.drop_column("console_accounts", column)
