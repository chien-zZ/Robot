from alembic import op

from myproject_kb.vector_v1 import encode

revision = "kb_0002"
down_revision = "kb_0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE chunk_vectors (
            chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id),
            features TEXT NOT NULL CHECK (json_valid(features) AND json_type(features) = 'array')
        )
    """)
    connection = op.get_bind()
    chunks = connection.exec_driver_sql("SELECT id, text FROM chunks ORDER BY id")
    for batch in chunks.partitions(256):
        connection.exec_driver_sql(
            "INSERT INTO chunk_vectors (chunk_id, features) VALUES (?, ?)",
            [(chunk_id, encode(text)) for chunk_id, text in batch],
        )


def downgrade() -> None:
    op.drop_table("chunk_vectors")
