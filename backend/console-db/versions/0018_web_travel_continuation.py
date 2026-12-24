"""Link receipt messages to the original travel request."""

from alembic import op

revision = "0018_web_travel_continuation"
down_revision = "0017_web_travel_intent"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE web_requests ADD COLUMN travel_request_id text,
        ADD FOREIGN KEY (account_id,travel_request_id) REFERENCES web_requests(account_id,id),
        ADD CHECK (travel_request_id IS NULL OR (travel_request_id<>id AND mode IS NULL));
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM web_requests WHERE travel_request_id IS NOT NULL) THEN
                RAISE EXCEPTION 'Web travel continuation history must be preserved';
            END IF;
        END; $$;
    """)
    op.drop_column("web_requests", "travel_request_id")
