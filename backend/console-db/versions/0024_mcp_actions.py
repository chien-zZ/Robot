"""Personal MCP connections and explicitly classified operations."""

from alembic import op

revision = "0024_mcp_actions"
down_revision = "0023_temporary_access"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE mcp_servers ADD COLUMN oauth jsonb;
        CREATE TABLE mcp_grants (
            account_id uuid NOT NULL REFERENCES console_accounts(id),
            server_id uuid NOT NULL REFERENCES mcp_servers(id),
            grant_id uuid NOT NULL DEFAULT gen_random_uuid(),
            secret text NOT NULL CHECK (length(secret)>0),
            expires_at timestamptz,
            PRIMARY KEY(account_id,server_id)
        );
        CREATE TABLE mcp_oauth_states (
            account_id uuid NOT NULL REFERENCES console_accounts(id),
            server_id uuid NOT NULL REFERENCES mcp_servers(id),
            revision integer NOT NULL,
            credential_version integer NOT NULL,
            state_hash text UNIQUE NOT NULL,
            verifier text NOT NULL,
            expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes',
            PRIMARY KEY(account_id,server_id)
        );
        -- 0019 used two anonymous multi-column checks. Identify the approval check by its expression.
        DO $$ DECLARE approval_name name;
        BEGIN
            SELECT conname INTO STRICT approval_name FROM pg_constraint
            WHERE conrelid='mcp_tools'::regclass AND contype='c'
                AND pg_get_constraintdef(oid) LIKE '%readOnly%';
            EXECUTE format('ALTER TABLE mcp_tools DROP CONSTRAINT %I', approval_name);
        END $$;
        ALTER TABLE mcp_tools
            ADD COLUMN personal boolean NOT NULL DEFAULT false,
            ADD COLUMN risk text,
            ADD CONSTRAINT mcp_tool_approval CHECK (
                CASE WHEN risk IS NOT NULL THEN (
                    risk IN ('R1','R2') AND personal AND attested_fingerprint IS NULL
                    AND state='approved' AND coalesce(definition->'writable'='true'::jsonb,false)
                ) ELSE (
                    state <> 'approved' OR coalesce(definition->>'readOnly'='declared',false)
                    OR (coalesce(definition->>'readOnly'='attestation_required',false) AND attested_fingerprint IS NOT NULL)
                ) END
            );
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM mcp_tools WHERE personal OR risk IS NOT NULL)
                OR EXISTS (SELECT 1 FROM mcp_grants)
                OR EXISTS (SELECT 1 FROM mcp_oauth_states)
                OR EXISTS (SELECT 1 FROM mcp_servers WHERE oauth IS NOT NULL) THEN
                RAISE EXCEPTION 'Preserve MCP connections and approvals';
            END IF;
        END $$;
        ALTER TABLE mcp_tools DROP CONSTRAINT mcp_tool_approval, DROP COLUMN personal, DROP COLUMN risk,
            ADD CONSTRAINT mcp_read_approval CHECK (
                state <> 'approved' OR coalesce(definition->>'readOnly'='declared',false)
                OR (coalesce(definition->>'readOnly'='attestation_required',false) AND attested_fingerprint IS NOT NULL)
            );
        DROP TABLE mcp_oauth_states, mcp_grants;
        ALTER TABLE mcp_servers DROP COLUMN oauth;
    """)
