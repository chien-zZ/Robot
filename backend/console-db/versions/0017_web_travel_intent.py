"""Preserve Web intent charges and the authorized travel case text."""

from alembic import op

revision = "0017_web_travel_intent"
down_revision = "0016_travel_revision"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE web_requests ADD COLUMN intent_attempts jsonb CHECK (jsonb_typeof(intent_attempts) = 'array');
        ALTER TABLE travel_tasks ADD COLUMN case_question text;
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM travel_tasks WHERE case_question IS NOT NULL)
                OR EXISTS (SELECT 1 FROM web_requests WHERE intent_attempts IS NOT NULL) THEN
                RAISE EXCEPTION 'Web intent history must be preserved';
            END IF;
        END; $$;
    """)
    op.drop_column("travel_tasks", "case_question")
    op.drop_column("web_requests", "intent_attempts")
