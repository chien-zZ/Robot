"""Add the travel draft, sandbox delivery ledger and metadata audit."""

import sqlalchemy as sa
from alembic import op

revision = "kb_runs_0002"
down_revision = "kb_runs_0001"


def upgrade() -> None:
    op.create_table(
        "travel_drafts",
        sa.Column("number", sa.String(40), primary_key=True),
        sa.Column("workspace", sa.String(128), nullable=False),
        sa.Column("subject", sa.String(128), nullable=False),
        sa.Column("snapshot", sa.JSON, nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("operation_key", sa.String(32), unique=True, nullable=False),
        sa.Column("ticket_number", sa.String(40)),
        sa.CheckConstraint("status IN ('draft', 'confirmed', 'pending', 'delivered', 'cancelled')"),
        sa.CheckConstraint("(status = 'delivered') = (ticket_number IS NOT NULL)"),
        schema="public",
    )
    op.create_table(
        "travel_sandbox_tickets",
        sa.Column("operation_key", sa.String(32), primary_key=True),
        sa.Column("number", sa.String(40), unique=True, nullable=False),
        sa.Column("workspace", sa.String(128), nullable=False),
        sa.Column("subject", sa.String(128), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        schema="public",
    )
    op.create_table(
        "travel_audit",
        sa.Column("id", sa.BigInteger, sa.Identity(), primary_key=True),
        sa.Column("draft_number", sa.String(40)),
        sa.Column("request_id", sa.String(36), nullable=False),
        sa.Column("workspace", sa.String(128), nullable=False),
        sa.Column("actor", sa.String(128), nullable=False),
        sa.Column("subject", sa.String(128)),
        sa.Column("decision", sa.String(24), nullable=False),
        sa.Column("outcome", sa.String(24), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        schema="public",
    )


def downgrade() -> None:
    op.drop_table("travel_audit", schema="public")
    op.drop_table("travel_sandbox_tickets", schema="public")
    op.drop_table("travel_drafts", schema="public")
