"""Provision web travel access separately from the credential-based demo."""

from alembic import op

revision = "0012_travel_bindings"
down_revision = "0011_account_management"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE console_travel_bindings (
            employee_id uuid PRIMARY KEY REFERENCES console_accounts (id),
            approver_id uuid NOT NULL REFERENCES console_accounts (id),
            grant_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
            workspace text NOT NULL DEFAULT 'travel-web' CHECK (workspace = 'travel-web'),
            CHECK (employee_id <> approver_id)
        )
    """)
    op.execute("""
        CREATE VIEW active_console_travel_bindings AS
        SELECT b.* FROM console_travel_bindings b
        JOIN console_accounts employee ON employee.id = b.employee_id
        JOIN console_accounts approver ON approver.id = b.approver_id
        WHERE employee.status = 'active' AND NOT employee.must_change_password
          AND approver.status = 'active' AND NOT approver.must_change_password
    """)


def downgrade():
    op.execute("DROP VIEW active_console_travel_bindings")
    op.drop_table("console_travel_bindings")
