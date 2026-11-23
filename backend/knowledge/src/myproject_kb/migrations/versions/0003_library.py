from alembic import op

revision = "kb_0003"
down_revision = "kb_0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """旧文档进入根目录，保留原 ID、文件、索引和 ACL。"""
    op.execute("""
        CREATE TABLE folders (
            id TEXT PRIMARY KEY NOT NULL,
            workspace TEXT NOT NULL,
            parent_id TEXT,
            name TEXT NOT NULL,
            UNIQUE (workspace, id),
            FOREIGN KEY (workspace, parent_id) REFERENCES folders(workspace, id)
        )
    """)
    # SQLite 的普通 UNIQUE 允许多个 NULL，根目录也需要检查同级重名。
    op.execute("""
        CREATE UNIQUE INDEX folders_sibling_name
        ON folders (workspace, coalesce(parent_id, ''), name)
    """)
    op.execute("ALTER TABLE documents ADD COLUMN folder_id TEXT REFERENCES folders(id)")
    op.execute("ALTER TABLE documents ADD COLUMN display_name TEXT")
    op.execute("CREATE INDEX documents_location ON documents (workspace, folder_id)")


def downgrade() -> None:
    raise RuntimeError("Downgrading this revision would delete library metadata")
