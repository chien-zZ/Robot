"""Keep editable service scope separate from catalog approvals."""

from alembic import op

revision = "0027_mcp_responsibility"
down_revision = "0026_mcp_account_profile"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE mcp_servers
            ADD COLUMN IF NOT EXISTS responsibility text NOT NULL DEFAULT '' CHECK (length(responsibility) <= 500),
            ADD COLUMN IF NOT EXISTS responsibility_stale boolean NOT NULL DEFAULT false
    """)


def downgrade():
    op.drop_column("mcp_servers", "responsibility_stale")
    op.drop_column("mcp_servers", "responsibility")
