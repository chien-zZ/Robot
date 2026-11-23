from alembic import op

revision = "kb_0004"
down_revision = "kb_0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """建立可选的稠密索引，补建由本地命令显式执行。"""
    op.execute("""
        CREATE TABLE chunk_embeddings (
            chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
            signature TEXT NOT NULL,
            dimensions INTEGER NOT NULL CHECK (dimensions BETWEEN 1 AND 8192),
            vector BLOB NOT NULL CHECK (typeof(vector) = 'blob' AND length(vector) = 4 * dimensions),
            PRIMARY KEY (chunk_id, signature)
        )
    """)
    op.execute("CREATE INDEX chunk_embeddings_signature ON chunk_embeddings (signature)")


def downgrade() -> None:
    raise RuntimeError("Downgrading this revision would delete the embedding index")
