"""Account-specific reply permissions and console settings."""
from alembic import op

revision = "0001_console"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE console_robots (
            slot text PRIMARY KEY, account text UNIQUE NOT NULL, enabled boolean NOT NULL DEFAULT false
        )
    """)
    op.execute("""
        CREATE TABLE console_grants (
            account text NOT NULL, kind text NOT NULL CHECK (kind IN ('friends','groups')),
            target text NOT NULL, PRIMARY KEY(account, kind, target)
        )
    """)
    op.execute("""
        CREATE TABLE console_model (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            revision integer NOT NULL DEFAULT 0, settings jsonb NOT NULL
        )
    """)
    op.execute("""INSERT INTO console_model(settings) VALUES ('{"mode":"fixed","text":"收到你的消息了。"}')""")


def downgrade():
    op.drop_table("console_model")
    op.drop_table("console_grants")
    op.drop_table("console_robots")
