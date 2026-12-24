"""Persist MCP server configuration, catalog approvals, and usage."""

from alembic import op

revision = "0019_mcp"
down_revision = "0018_web_travel_continuation"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE mcp_servers (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
            notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
            endpoint text NOT NULL,
            auth_mode text NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'bearer', 'header', 'query')),
            auth_name text,
            secret text,
            query_params jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(query_params) = 'object'),
            extra_headers jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(extra_headers) = 'object'),
            enabled boolean NOT NULL DEFAULT false,
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            execution_revision integer NOT NULL DEFAULT 1 CHECK (execution_revision > 0),
            dispatch_revision integer NOT NULL DEFAULT 1 CHECK (dispatch_revision > 0),
            connect_ms integer NOT NULL DEFAULT 10000 CHECK (connect_ms BETWEEN 100 AND 30000),
            execution_ms integer NOT NULL DEFAULT 30000 CHECK (execution_ms BETWEEN 100 AND 120000),
            calls_per_turn integer NOT NULL DEFAULT 3 CHECK (calls_per_turn BETWEEN 1 AND 3),
            result_bytes integer NOT NULL DEFAULT 32768 CHECK (result_bytes BETWEEN 1024 AND 32768),
            daily_limit integer CHECK (daily_limit > 0),
            monthly_limit integer CHECK (monthly_limit > 0),
            health_interval_seconds integer CHECK (health_interval_seconds BETWEEN 900 AND 604800),
            health_daily_limit integer NOT NULL DEFAULT 24 CHECK (health_daily_limit BETWEEN 1 AND 96),
            discovered_at timestamptz,
            deleted_at timestamptz,
            CHECK ((auth_mode IN ('header', 'query')) = (auth_name IS NOT NULL)),
            CHECK ((auth_mode = 'none' OR deleted_at IS NOT NULL) = (secret IS NULL)),
            CHECK (deleted_at IS NULL OR NOT enabled)
        );
        CREATE UNIQUE INDEX mcp_live_endpoint ON mcp_servers(endpoint) WHERE deleted_at IS NULL;
        CREATE TABLE mcp_tools (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            server_id uuid NOT NULL REFERENCES mcp_servers(id),
            remote_name text NOT NULL CHECK (length(remote_name) BETWEEN 1 AND 128),
            definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
            fingerprint text NOT NULL,
            attested_fingerprint text,
            state text NOT NULL DEFAULT 'off' CHECK (state IN ('off', 'approved', 'held', 'missing')),
            execution_revision integer NOT NULL DEFAULT 1 CHECK (execution_revision > 0),
            dispatch_revision integer NOT NULL DEFAULT 1 CHECK (dispatch_revision > 0),
            UNIQUE (server_id, remote_name),
            UNIQUE (server_id, id),
            CHECK (attested_fingerprint IS NULL OR (state = 'approved' AND attested_fingerprint = fingerprint)),
            CHECK (state <> 'approved' OR coalesce(definition->>'readOnly' = 'declared', false)
                OR (coalesce(definition->>'readOnly' = 'attestation_required', false) AND attested_fingerprint IS NOT NULL))
        );
        CREATE TABLE mcp_health (
            server_id uuid PRIMARY KEY REFERENCES mcp_servers(id),
            lease_id uuid,
            lease_until timestamptz,
            checked_at timestamptz,
            status text,
            next_check_at timestamptz,
            cooldown_until timestamptz,
            auth_blocked_at timestamptz,
            transient_failures integer NOT NULL DEFAULT 0 CHECK (transient_failures BETWEEN 0 AND 3),
            CHECK ((lease_id IS NULL) = (lease_until IS NULL))
        );
        CREATE TABLE mcp_calls (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            server_id uuid NOT NULL REFERENCES mcp_servers(id),
            tool_id uuid,
            server_revision integer NOT NULL CHECK (server_revision > 0),
            kind text NOT NULL CHECK (kind IN ('tool', 'manual', 'scheduled')),
            turn_id uuid,
            call_key text,
            attempt smallint NOT NULL DEFAULT 1 CHECK (attempt IN (1, 2)),
            dispatched boolean NOT NULL DEFAULT false,
            started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            finished_at timestamptz,
            outcome text,
            FOREIGN KEY (server_id, tool_id) REFERENCES mcp_tools(server_id, id),
            CHECK ((kind = 'tool' AND num_nonnulls(tool_id, turn_id, call_key) = 3)
                OR (kind <> 'tool' AND num_nonnulls(tool_id, turn_id, call_key) = 0 AND attempt = 1)),
            CHECK ((finished_at IS NULL) = (outcome IS NULL)),
            UNIQUE (turn_id, call_key, attempt)
        );
    """)
    create_administration_tables()


def create_administration_tables():
    op.execute("""
        CREATE INDEX mcp_server_usage ON mcp_calls(server_id, kind, started_at);
        CREATE INDEX mcp_turn_usage ON mcp_calls(turn_id, server_id) WHERE kind = 'tool';
        CREATE TABLE mcp_drafts (
            target text PRIMARY KEY,
            id uuid NOT NULL DEFAULT gen_random_uuid(),
            account_id uuid NOT NULL REFERENCES console_accounts(id),
            binding text NOT NULL,
            tools jsonb NOT NULL CHECK (jsonb_typeof(tools) = 'array'),
            started_at timestamptz NOT NULL,
            discovered_at timestamptz NOT NULL,
            expires_at timestamptz NOT NULL
        );
        CREATE TABLE mcp_provisioned_endpoints (
            endpoint text PRIMARY KEY,
            server_id uuid NOT NULL REFERENCES mcp_servers(id)
        );
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM mcp_servers) THEN
                RAISE EXCEPTION 'MCP configuration and usage must be preserved';
            END IF;
        END; $$;
    """)
    op.drop_table("mcp_calls")
    op.drop_table("mcp_health")
    op.drop_table("mcp_drafts")
    op.drop_table("mcp_provisioned_endpoints")
    op.drop_table("mcp_tools")
    op.drop_table("mcp_servers")
