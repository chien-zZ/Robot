import sqlalchemy as sa
from alembic import op

revision = "kb_runs_0001"
down_revision = None


def upgrade() -> None:
    op.create_table(
        "runs",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("workspace", sa.String(128), nullable=False),
        sa.Column("principal", sa.String(128), nullable=False),
        sa.Column("request", sa.String(500), nullable=False),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("plan", sa.JSON),
        sa.Column("evidence", sa.JSON),
        sa.CheckConstraint(
            "status IN ('running', 'completed', 'insufficient_evidence', 'tool_error')",
            name="ck_runs_status",
        ),
        schema="public",
    )
    op.create_index(
        "ix_runs_owner_history",
        "runs",
        ["workspace", "principal", "created_at", "id"],
        schema="public",
    )
    op.create_table(
        "run_steps",
        sa.Column("run_id", sa.String(32), sa.ForeignKey("public.runs.id"), primary_key=True),
        sa.Column("sequence", sa.Integer, primary_key=True),
        sa.Column("node", sa.String(32), nullable=False),
        sa.Column("status", sa.String(32), nullable=False),
        sa.CheckConstraint("sequence > 0", name="ck_run_steps_sequence"),
        sa.CheckConstraint(
            "status IN ('ok', 'insufficient_evidence', 'tool_error')",
            name="ck_run_steps_status",
        ),
        schema="public",
    )


def downgrade() -> None:
    op.drop_table("run_steps", schema="public")
    op.drop_table("runs", schema="public")
