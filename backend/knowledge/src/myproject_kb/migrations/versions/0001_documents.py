from alembic import op

revision = "kb_0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE documents (
            id TEXT PRIMARY KEY NOT NULL,
            workspace TEXT NOT NULL,
            owner TEXT NOT NULL,
            visibility TEXT NOT NULL,
            acl_scope TEXT NOT NULL,
            filename TEXT NOT NULL,
            digest TEXT NOT NULL,
            original BLOB NOT NULL,
            UNIQUE (workspace, visibility, acl_scope, digest)
        )
    """)
    op.execute("""
        CREATE TABLE chunks (
            id INTEGER PRIMARY KEY,
            document_id TEXT NOT NULL REFERENCES documents(id),
            ordinal INTEGER NOT NULL,
            page INTEGER,
            line_start INTEGER,
            line_end INTEGER,
            text TEXT NOT NULL,
            UNIQUE (document_id, ordinal)
        )
    """)
    op.execute("CREATE VIRTUAL TABLE chunk_index USING fts5(terms)")


def downgrade() -> None:
    raise RuntimeError("Downgrading this revision would delete knowledge-base data")
