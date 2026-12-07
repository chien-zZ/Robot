"""Durable identities for web and console accounts."""
from alembic import op

revision = "0002_console_accounts"
down_revision = "0001_console"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE console_accounts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            email text COLLATE "C" NOT NULL UNIQUE
                CHECK (email = lower(email) AND email = btrim(email) AND octet_length(email) BETWEEN 3 AND 254),
            password_hash text NOT NULL CHECK (password_hash <> ''),
            role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
            created_at timestamptz NOT NULL DEFAULT now(),
            email_verified_at timestamptz
        )
    """)


def downgrade():
    op.drop_table("console_accounts")
