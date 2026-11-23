from alembic import op

revision = "kb_0005"
down_revision = "kb_0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """保存 Markdown 片段所属的标题路径，不改变历史片段的编号。"""
    op.execute("ALTER TABLE chunks ADD COLUMN section_path TEXT NOT NULL DEFAULT '[]'")


def downgrade() -> None:
    raise RuntimeError("Downgrading this revision would delete chunk section metadata")
