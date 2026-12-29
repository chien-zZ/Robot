"""Meter bounded travel corrections in the existing attempt ledger."""

from alembic import op

revision = "0016_travel_revision"
down_revision = "0015_travel_review"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE travel_task_attempts DROP CONSTRAINT travel_task_attempts_kind_check,
            ADD CONSTRAINT travel_task_attempts_kind_check CHECK (kind IN ('model', 'tool', 'revision'));
        CREATE UNIQUE INDEX travel_one_revision_attempt ON travel_task_attempts(task_id) WHERE kind='revision';
        ALTER TABLE travel_review_events ADD COLUMN revision_outcome text CHECK (revision_outcome IS NULL OR action='revise');
    """)


def downgrade():
    # The old constraint refuses a downgrade that would discard recorded charges.
    op.execute("""
        ALTER TABLE travel_task_attempts DROP CONSTRAINT travel_task_attempts_kind_check,
            ADD CONSTRAINT travel_task_attempts_kind_check CHECK (kind IN ('model', 'tool'));
        DROP INDEX travel_one_revision_attempt;
        ALTER TABLE travel_review_events DROP COLUMN revision_outcome;
    """)
