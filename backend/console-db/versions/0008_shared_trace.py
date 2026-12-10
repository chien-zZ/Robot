"""Persist shared Node and Python request diagnostics."""
from alembic import op

revision = "0008_shared_trace"
down_revision = "0007_chat_storage"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE trace (
            id text PRIMARY KEY, started bigint NOT NULL, ended bigint, platform text NOT NULL,
            slot text NOT NULL, scope text, revoked boolean NOT NULL DEFAULT false
        );
        CREATE INDEX trace_scope ON trace(scope);
        CREATE INDEX trace_started ON trace(started,id);
        CREATE INDEX trace_ended ON trace(ended) WHERE ended IS NOT NULL;
        CREATE TABLE event (
            id text PRIMARY KEY, trace_id text NOT NULL REFERENCES trace ON DELETE CASCADE,
            at bigint NOT NULL, stage text NOT NULL, status text NOT NULL, tool text,
            detail text NOT NULL, body_status text NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY
        );
        CREATE INDEX event_trace ON event(trace_id,seq);
        CREATE INDEX event_search ON event(stage,status,tool,at);
        CREATE TABLE body (
            id text PRIMARY KEY REFERENCES event ON DELETE CASCADE, content text NOT NULL, bytes integer NOT NULL
        );
        CREATE TABLE knowledge_trace (id text PRIMARY KEY REFERENCES trace ON DELETE CASCADE);
    """)


def downgrade():
    for table in ("knowledge_trace", "body", "event", "trace"):
        op.drop_table(table)
