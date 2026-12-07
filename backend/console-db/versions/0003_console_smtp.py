"""Encrypted SMTP settings for registration mail."""
from alembic import op

revision = "0003_console_smtp"
down_revision = "0002_console_accounts"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE console_model ADD COLUMN smtp_secret text NOT NULL DEFAULT ''")


def downgrade():
    op.drop_column("console_model", "smtp_secret")
