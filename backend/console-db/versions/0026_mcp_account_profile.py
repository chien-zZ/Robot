"""Store optional encrypted provider identity on each personal MCP grant."""

from alembic import op

revision = "0026_mcp_account_profile"
down_revision = "0025_knowledge_history"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE mcp_grants ADD COLUMN IF NOT EXISTS account_profile text")


def downgrade():
    op.drop_column("mcp_grants", "account_profile")
