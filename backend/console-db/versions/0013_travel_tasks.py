"""Store web travel checkpoints and links to authoritative drafts."""

from alembic import op

revision = "0013_travel_tasks"
down_revision = "0012_travel_bindings"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE travel_tasks (
            id text PRIMARY KEY, account_id uuid NOT NULL REFERENCES console_accounts(id),
            request_id uuid NOT NULL, workspace text NOT NULL, grant_id uuid NOT NULL,
            plan_version integer NOT NULL CHECK (plan_version > 0),
            checkpoint_version integer NOT NULL DEFAULT 0 CHECK (checkpoint_version >= 0),
            trace_id text, proposal_attempt_id uuid NOT NULL, budget jsonb NOT NULL,
            status text NOT NULL DEFAULT 'running' CHECK (status IN (
                'running', 'failed', 'cancelled', 'insufficient_evidence', 'waiting_input',
                'waiting_confirmation', 'waiting_reconciliation'
            )),
            stop_reason text,
            UNIQUE (account_id, request_id),
            CHECK (id = account_id::text || ':' || request_id::text)
        );
        CREATE TABLE travel_task_steps (
            task_id text REFERENCES travel_tasks(id), step_id text CHECK (step_id IN ('classify', 'evidence', 'draft')),
            attempt_id uuid NOT NULL, operation_key text NOT NULL UNIQUE, result jsonb,
            PRIMARY KEY (task_id, step_id)
        );
        CREATE TABLE travel_task_drafts (
            task_id text PRIMARY KEY REFERENCES travel_tasks(id),
            draft_number text NOT NULL UNIQUE REFERENCES travel_drafts(number),
            draft_version integer NOT NULL CHECK (draft_version > 0)
        );
    """)


def downgrade():
    for table in ("travel_task_drafts", "travel_task_steps", "travel_tasks"):
        op.drop_table(table)
