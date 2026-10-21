"""Drop the redundant candidate profile user index."""

from alembic import op

revision = "0003_cleanup_profile_index"
down_revision = "0002_resume_knowledge"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_index("ix_candidate_profiles_user_id", table_name="candidate_profiles")


def downgrade() -> None:
    op.create_index("ix_candidate_profiles_user_id", "candidate_profiles", ["user_id"])
