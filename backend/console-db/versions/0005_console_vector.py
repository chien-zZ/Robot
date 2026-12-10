"""Enable pgvector in the console database."""
from alembic import op

revision = "0005_console_vector"
down_revision = "0004_account_workspace"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("CREATE EXTENSION vector")


def downgrade():
    op.execute("DROP EXTENSION vector RESTRICT")
