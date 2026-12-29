"""Support inherited and per-tool MCP circuit limits."""

from alembic import op

revision = "0021_tool_policy"
down_revision = "0020_web_progress"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE mcp_servers DROP CONSTRAINT mcp_servers_calls_per_turn_check,
            ALTER COLUMN calls_per_turn DROP NOT NULL, ALTER COLUMN calls_per_turn DROP DEFAULT,
            ADD CONSTRAINT mcp_servers_calls_per_turn_check CHECK (calls_per_turn BETWEEN 1 AND 48),
            ADD COLUMN consecutive_failures integer CHECK (consecutive_failures BETWEEN 1 AND 12);
        UPDATE mcp_servers SET calls_per_turn = NULL, revision = revision + 1 WHERE calls_per_turn = 3;
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM mcp_servers WHERE calls_per_turn >= 3 OR consecutive_failures IS NOT NULL) THEN
                RAISE EXCEPTION 'Explicit MCP tool policy overrides must be preserved';
            END IF;
        END; $$;
        UPDATE mcp_servers SET calls_per_turn = 3, revision = revision + 1 WHERE calls_per_turn IS NULL;
        ALTER TABLE mcp_servers DROP COLUMN consecutive_failures, DROP CONSTRAINT mcp_servers_calls_per_turn_check,
            ALTER COLUMN calls_per_turn SET NOT NULL, ALTER COLUMN calls_per_turn SET DEFAULT 3,
            ADD CONSTRAINT mcp_servers_calls_per_turn_check CHECK (calls_per_turn BETWEEN 1 AND 3);
    """)
