"""Add authorized document storage, lexical terms and pgvector embeddings."""
from alembic import op

revision = "0009_knowledge_storage"
down_revision = "0008_shared_trace"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE folders (
            id text PRIMARY KEY, workspace text NOT NULL, parent_id text, name text NOT NULL,
            UNIQUE(workspace,id), FOREIGN KEY(workspace,parent_id) REFERENCES folders(workspace,id)
        );
        CREATE UNIQUE INDEX folders_sibling_name ON folders(workspace, coalesce(parent_id,''),name);
        CREATE TABLE documents (
            id text PRIMARY KEY, workspace text NOT NULL, owner text NOT NULL, visibility text NOT NULL,
            acl_scope text NOT NULL, filename text NOT NULL, digest text NOT NULL, original bytea NOT NULL,
            folder_id text, display_name text, UNIQUE(workspace,visibility,acl_scope,digest),
            FOREIGN KEY(workspace,folder_id) REFERENCES folders(workspace,id)
        );
        CREATE INDEX documents_location ON documents(workspace,folder_id);
        CREATE TABLE chunks (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, document_id text NOT NULL REFERENCES documents ON DELETE CASCADE,
            ordinal bigint NOT NULL, page integer, line_start integer, line_end integer, text text NOT NULL,
            section_path text NOT NULL DEFAULT '[]', terms text[] NOT NULL, UNIQUE(document_id,ordinal)
        );
        CREATE INDEX chunk_terms ON chunks USING gin(terms);
        CREATE TABLE chunk_vectors (
            chunk_id bigint PRIMARY KEY REFERENCES chunks ON DELETE CASCADE, features text NOT NULL
        );
        CREATE TABLE chunk_embeddings (
            chunk_id bigint REFERENCES chunks ON DELETE CASCADE, signature text NOT NULL,
            dimensions integer NOT NULL CHECK (dimensions BETWEEN 1 AND 8192),
            vector vector NOT NULL CHECK (vector_dims(vector) = dimensions), PRIMARY KEY(chunk_id,signature)
        );
        CREATE INDEX chunk_embeddings_signature ON chunk_embeddings(signature,dimensions);
        CREATE TABLE trace_cleanup (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, cutoff bigint NOT NULL);
    """)


def downgrade():
    for table in ("trace_cleanup", "chunk_embeddings", "chunk_vectors", "chunks", "documents", "folders"):
        op.drop_table(table)
