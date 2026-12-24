"""Store travel resume events, execution leases, and durable attempt charges."""

from alembic import op

revision = "0014_travel_resume"
down_revision = "0013_travel_tasks"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE travel_tasks
            ADD COLUMN execution_owner uuid,
            ADD COLUMN execution_expires_at timestamptz,
            ADD COLUMN budget_model_limit integer,
            ADD COLUMN budget_tool_limit integer,
            ADD COLUMN budget_active_limit_ms integer,
            ADD CONSTRAINT travel_execution_lease CHECK (
                (execution_owner IS NULL) = (execution_expires_at IS NULL)
            ),
            ADD CONSTRAINT travel_attempt_budget_limits CHECK (
                num_nonnulls(budget_model_limit, budget_tool_limit, budget_active_limit_ms) IN (0, 3)
                AND budget_model_limit >= 0 AND budget_tool_limit >= 0 AND budget_active_limit_ms > 0
            );
        CREATE TABLE travel_resume_events (
            task_id text REFERENCES travel_tasks(id), event_id uuid,
            expected_checkpoint_version integer NOT NULL CHECK (expected_checkpoint_version >= 0),
            plan_version integer NOT NULL CHECK (plan_version > 0),
            receipt_type text NOT NULL CHECK (receipt_type IN ('fare_ticket', 'boarding_pass', 'hotel_invoice')),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (task_id, event_id),
            UNIQUE (task_id, plan_version)
        );
        CREATE TABLE travel_task_attempts (
            task_id text REFERENCES travel_tasks(id), attempt_id uuid,
            plan_version integer NOT NULL CHECK (plan_version > 0),
            checkpoint_version integer NOT NULL CHECK (checkpoint_version >= 0),
            execution_owner uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('model', 'tool')),
            step_id text CHECK (step_id IN ('classify', 'evidence', 'draft')),
            operation_key text CHECK (operation_key ~ '^[a-f0-9]{32}$'),
            reserved_at timestamptz NOT NULL,
            reserved_ms integer NOT NULL CHECK (reserved_ms > 0),
            settled_at timestamptz,
            settled_ms integer CHECK (settled_ms BETWEEN 0 AND reserved_ms),
            PRIMARY KEY (task_id, attempt_id),
            CHECK ((settled_at IS NULL) = (settled_ms IS NULL)),
            CHECK ((kind = 'tool') = (step_id IS NOT NULL) AND (step_id IS NULL) = (operation_key IS NULL))
        );
    """)


def downgrade():
    op.drop_table("travel_task_attempts")
    op.drop_table("travel_resume_events")
    op.execute("""
        ALTER TABLE travel_tasks
            DROP CONSTRAINT travel_execution_lease,
            DROP CONSTRAINT travel_attempt_budget_limits,
            DROP COLUMN execution_owner,
            DROP COLUMN execution_expires_at,
            DROP COLUMN budget_model_limit,
            DROP COLUMN budget_tool_limit,
            DROP COLUMN budget_active_limit_ms;
    """)
