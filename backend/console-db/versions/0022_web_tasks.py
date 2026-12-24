"""Store generic Web tasks and their fenced execution attempts."""

from alembic import op

revision = "0022_web_tasks"
down_revision = "0021_tool_policy"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE web_tasks (
            id uuid PRIMARY KEY,
            account_id text NOT NULL,
            thread_id text NOT NULL,
            origin_id text NOT NULL,
            goal text NOT NULL,
            intent text NOT NULL CHECK (intent IN ('plan','execute')),
            graph jsonb NOT NULL CHECK (octet_length(graph::text) <= 65536),
            inputs jsonb NOT NULL DEFAULT '{}',
            budget jsonb NOT NULL,
            version integer NOT NULL DEFAULT 1 CHECK (version > 0),
            state text NOT NULL CHECK (state IN ('paused','running','closed','cancelled')),
            owner_id text,
            active_since timestamptz,
            expires_at timestamptz,
            active_ms integer NOT NULL DEFAULT 0 CHECK (active_ms >= 0),
            CHECK ((state='running') = (owner_id IS NOT NULL)),
            CHECK ((owner_id IS NULL AND active_since IS NULL AND expires_at IS NULL) OR
                   (owner_id IS NOT NULL AND active_since IS NOT NULL AND expires_at > active_since)),
            UNIQUE (account_id,origin_id),
            UNIQUE (account_id,thread_id,id),
            FOREIGN KEY (account_id,thread_id) REFERENCES web_threads(account_id,id) ON DELETE CASCADE,
            FOREIGN KEY (account_id,origin_id) REFERENCES web_requests(account_id,id) ON DELETE CASCADE
        );
        CREATE INDEX web_tasks_pending ON web_tasks(account_id,thread_id) WHERE state IN ('paused','running');
        CREATE TABLE web_task_events (
            account_id text NOT NULL,
            thread_id text NOT NULL,
            request_id text NOT NULL,
            task_id uuid NOT NULL,
            version integer NOT NULL,
            payload jsonb NOT NULL,
            PRIMARY KEY (account_id,request_id),
            FOREIGN KEY (account_id,request_id) REFERENCES web_requests(account_id,id) ON DELETE CASCADE,
            FOREIGN KEY (account_id,thread_id,task_id) REFERENCES web_tasks(account_id,thread_id,id) ON DELETE CASCADE
        );
        CREATE TABLE web_task_attempts (
            task_id uuid NOT NULL REFERENCES web_tasks(id) ON DELETE CASCADE,
            step_id text NOT NULL,
            version integer NOT NULL,
            identity jsonb NOT NULL CHECK (octet_length(identity::text) <= 65536),
            receipt jsonb CHECK (octet_length(receipt::text) <= 49152),
            PRIMARY KEY (task_id,step_id)
        );
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM web_tasks) THEN
                RAISE EXCEPTION 'Web task checkpoints must be preserved';
            END IF;
        END; $$;
    """)
    op.drop_table("web_task_attempts")
    op.drop_table("web_task_events")
    op.drop_table("web_tasks")
