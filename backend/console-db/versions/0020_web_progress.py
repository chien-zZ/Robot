"""Persist safe Web execution steps for the current request attempt."""

from alembic import op

revision = "0020_web_progress"
down_revision = "0019_mcp"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE web_requests ADD COLUMN progress jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(progress) = 'array' AND jsonb_array_length(progress) <= 128)
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM web_requests WHERE progress <> '[]'::jsonb) THEN
                RAISE EXCEPTION 'Web execution progress must be preserved';
            END IF;
        END; $$;
    """)
    op.drop_column("web_requests", "progress")
