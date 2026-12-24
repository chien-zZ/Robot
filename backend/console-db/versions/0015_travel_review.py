"""Persist idempotency records for travel review actions."""

from alembic import op

revision = "0015_travel_review"
down_revision = "0014_travel_resume"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE travel_review_events (
            task_id text REFERENCES travel_tasks(id), event_id uuid,
            actor_id uuid NOT NULL REFERENCES console_accounts(id),
            action text NOT NULL CHECK (action IN ('confirm', 'withdraw', 'revise', 'approve')),
            expected_checkpoint_version integer NOT NULL CHECK (expected_checkpoint_version >= 0),
            draft_version integer NOT NULL CHECK (draft_version > 0),
            draft_digest text NOT NULL CHECK (draft_digest ~ '^[0-9a-f]{64}$'),
            payload_fingerprint text NOT NULL CHECK (payload_fingerprint ~ '^[0-9a-f]{64}$'),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (task_id, event_id)
        )
    """)


def downgrade():
    op.drop_table("travel_review_events")
