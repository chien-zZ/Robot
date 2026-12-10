"""Install the existing workflow and travel schema in the console database."""
from pathlib import Path
from runpy import run_path

revision = "0010_workflow_storage"
down_revision = "0009_knowledge_storage"
branch_labels = None
depends_on = None

MIGRATIONS = Path(__file__).resolve().parents[2] / "knowledge/src/myproject_kb/runs_migrations/versions"


def workflow_scripts():
    for prefix in ("0001", "0002"):
        script, = MIGRATIONS.glob(f"{prefix}_*.py")
        yield run_path(str(script))


def upgrade():
    for migration in workflow_scripts():
        migration["upgrade"]()


def downgrade():
    for migration in reversed(list(workflow_scripts())):
        migration["downgrade"]()
