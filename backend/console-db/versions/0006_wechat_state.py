"""Store WeChat cursor and operation keys in the managed database."""
from alembic import op

revision = "0006_wechat_state"
down_revision = "0005_console_vector"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE wx_progress (
            scope text PRIMARY KEY,
            cursor numeric NOT NULL DEFAULT 0 CHECK (cursor >= 0 AND scale(cursor) = 0),
            since bigint NOT NULL
        );
        CREATE TABLE wx_login (
            slot integer PRIMARY KEY CHECK (slot IN (1, 2)),
            operation text NOT NULL
        );
    """)


def downgrade():
    op.drop_table("wx_login")
    op.drop_table("wx_progress")
