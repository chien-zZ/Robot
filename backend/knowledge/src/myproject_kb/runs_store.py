import os
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import Engine, make_url

from .checklist import READABLE_FORMATS, TITLE

RUN_DATABASE_ENV = "MYPROJECT_KB_RUN_DATABASE_URL"
REVISION = "kb_runs_0001"
TRAVEL_REVISION = "kb_runs_0002"
VERSION_TABLE = "kb_runs_alembic_version"
SCHEMA = "public"
metadata = sa.MetaData(schema=SCHEMA)

runs = sa.Table(
    "runs",
    metadata,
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
)
sa.Index("ix_runs_owner_history", runs.c.workspace, runs.c.principal, runs.c.created_at, runs.c.id)

run_steps = sa.Table(
    "run_steps",
    metadata,
    sa.Column("run_id", sa.ForeignKey(runs.c.id), primary_key=True),
    sa.Column("sequence", sa.Integer, primary_key=True),
    sa.Column("node", sa.String(32), nullable=False),
    sa.Column("status", sa.String(32), nullable=False),
    sa.CheckConstraint("sequence > 0", name="ck_run_steps_sequence"),
    sa.CheckConstraint(
        "status IN ('ok', 'insufficient_evidence', 'tool_error')",
        name="ck_run_steps_status",
    ),
)

travel_drafts = sa.Table(
    "travel_drafts", metadata,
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
)
travel_tickets = sa.Table(
    "travel_sandbox_tickets", metadata,
    sa.Column("operation_key", sa.String(32), primary_key=True),
    sa.Column("number", sa.String(40), unique=True, nullable=False),
    sa.Column("workspace", sa.String(128), nullable=False),
    sa.Column("subject", sa.String(128), nullable=False),
    sa.Column("digest", sa.String(64), nullable=False),
)
travel_audit = sa.Table(
    "travel_audit", metadata,
    sa.Column("id", sa.BigInteger, sa.Identity(), primary_key=True),
    sa.Column("draft_number", sa.String(40)),
    sa.Column("request_id", sa.String(36), nullable=False),
    sa.Column("workspace", sa.String(128), nullable=False),
    sa.Column("actor", sa.String(128), nullable=False),
    sa.Column("subject", sa.String(128)),
    sa.Column("decision", sa.String(24), nullable=False),
    sa.Column("outcome", sa.String(24), nullable=False),
    sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
)


class RunStoreUnavailable(RuntimeError):
    pass


def run_engine() -> Engine:
    value = os.environ.get(RUN_DATABASE_ENV, "").strip()
    if not value:
        raise RunStoreUnavailable("Workflow database is not configured")
    try:
        url = make_url(value)
    except (sa.exc.ArgumentError, ValueError):
        raise RunStoreUnavailable("Invalid workflow database configuration") from None
    if url.drivername not in {"postgresql", "postgresql+psycopg"} or not url.database:
        raise RunStoreUnavailable("Workflow storage requires a dedicated PostgreSQL database")
    return sa.create_engine(
        url.set(drivername="postgresql+psycopg"),
        connect_args={"connect_timeout": 3},
        hide_parameters=True,
        pool_pre_ping=True,
    )


def require_revision(connection: sa.Connection, *, travel: bool = False) -> str:
    revisions = (
        connection.exec_driver_sql(f"SELECT version_num FROM {SCHEMA}.{VERSION_TABLE}")
        .scalars()
        .all()
    )
    supported = (TRAVEL_REVISION,) if travel else (REVISION, TRAVEL_REVISION)
    if len(revisions) != 1 or revisions[0] not in supported:
        raise RunStoreUnavailable("Apply workflow database migrations")
    return revisions[0]


class RunStore:
    def __init__(self, engine: Engine):
        self.engine = engine

    def create(self, acl: tuple[str, str], request: str) -> str:
        run_id = uuid4().hex
        with self.engine.begin() as db:
            require_revision(db)
            db.execute(
                runs.insert().values(
                    id=run_id, workspace=acl[0], principal=acl[1], request=request, status="running"
                )
            )
        return run_id

    def save_checklist(self, acl: tuple[str, str], run_id: str, evidence: dict) -> None:
        """原子保存完整清单。同一所有者并发重试时沿用首先提交的结果。"""
        with self.engine.begin() as db:
            require_revision(db)
            db.execute(
                insert(runs)
                .values(
                    id=run_id,
                    workspace=acl[0],
                    principal=acl[1],
                    request=TITLE,
                    status="completed",
                    evidence=evidence,
                )
                .on_conflict_do_nothing(index_elements=[runs.c.id])
            )

    def record(self, run_id: str, sequence: int, node: str, status: str) -> None:
        with self.engine.begin() as db:
            db.execute(
                run_steps.insert().values(
                    run_id=run_id, sequence=sequence, node=node, status=status
                )
            )

    def finish(self, run_id: str, status: str, plan: list[str] | None, evidence: list) -> None:
        with self.engine.begin() as db:
            db.execute(
                runs.update()
                .where(runs.c.id == run_id)
                .values(status=status, plan=plan, evidence=evidence)
            )

    def owned(self, acl: tuple[str, str]) -> sa.Select:
        return sa.select(runs).where(
            runs.c.workspace == acl[0], runs.c.principal == acl[1], runs.c.status != "running"
        )

    def list(self, acl: tuple[str, str], visible, checklist) -> list[dict]:
        with self.engine.connect() as db:
            require_revision(db)
            results = db.execute(
                self.owned(acl)
                .with_only_columns(
                    runs.c.id, runs.c.request, runs.c.status, runs.c.created_at, runs.c.evidence
                )
                .order_by(runs.c.created_at.desc(), runs.c.id.desc())
                .execution_options(yield_per=50)
            )
            entries = []
            for row in results.mappings():
                evidence = row["evidence"]
                if is_checklist(evidence):
                    extra, _, _ = checklist(evidence)
                    entries.append({**summary(row), **extra})
                elif visible(evidence) is not None:
                    entries.append(summary(row))
                if len(entries) == 50:
                    break
            return entries

    def detail(self, acl: tuple[str, str], run_id: str, visible, checklist) -> dict | None:
        with self.engine.connect() as db:
            require_revision(db)
            row = db.execute(self.owned(acl).where(runs.c.id == run_id)).mappings().one_or_none()
            if row is None:
                return None
            evidence = row["evidence"]
            if is_checklist(evidence):
                extra, citations, result = checklist(evidence)
                return {
                    **summary(row),
                    **extra,
                    "plan": None,
                    "citations": citations,
                    "steps": [],
                    "checklist": result,
                }
            citations = visible(evidence)
            if citations is None:
                return None
            steps = db.execute(
                sa.select(run_steps.c.sequence, run_steps.c.node, run_steps.c.status)
                .where(run_steps.c.run_id == run_id)
                .order_by(run_steps.c.sequence)
            ).mappings()
            return {
                **summary(row),
                "plan": row["plan"],
                "citations": citations,
                "steps": [dict(step) for step in steps],
            }


def summary(row) -> dict:
    return {key: row[key] for key in ("id", "request", "status", "created_at")}


def is_checklist(evidence) -> bool:
    """旧处理方案的证据为数组，清单使用可辨识且带版本号的对象。"""
    return isinstance(evidence, dict) and evidence.get("format") in READABLE_FORMATS
