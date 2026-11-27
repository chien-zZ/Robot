from alembic import op

revision = "kb_0006"
down_revision = "kb_0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE trace_cleanup (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cutoff INTEGER
        )
    """)


def downgrade() -> None:
    raise RuntimeError("Downgrading would discard pending trace cleanup")
