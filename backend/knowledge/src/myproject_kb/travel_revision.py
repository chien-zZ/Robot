"""Bounded receipt correction for an editable Web travel draft."""

from fastapi import HTTPException
from psycopg.errors import QueryCanceled
from psycopg.types.json import Json

from .db import write_transaction
from .http_contract import Caller
from .policy_receipts import RECEIPT_TYPES
from .travel_review import (
    advance_review_checkpoint, grounded_preview, locked_employee_review,
    record_review_event, replayed_review_event, require_exact_review,
)
from .travel_ticket import draft_digest, draft_snapshot

REVISION_LIMIT_MS = 12000


def require_editable(row, preview, call):
    require_exact_review(row, call)
    if preview["read_only"]:
        raise HTTPException(409, "TRAVEL_REVIEW_READ_ONLY")
    if row["status"] != "draft" or preview["receipt_type"] == call.receipt_type:
        raise HTTPException(409, "TRAVEL_REVIEW_STATE_CONFLICT")


def reserve_revision(db, row, account, call):
    task_id = row["task_id"]
    usage = db.execute("""
        SELECT coalesce(sum(coalesce(settled_ms,reserved_ms)),0) AS charged, bool_or(kind='revision') AS used
        FROM travel_task_attempts WHERE task_id=%s
    """, (task_id,)).fetchone()
    milliseconds = min(REVISION_LIMIT_MS, row["budget_active_limit_ms"] - usage["charged"])
    if usage["used"] or milliseconds <= 0:
        raise HTTPException(409, "TRAVEL_REVISION_BUDGET")
    record_review_event(db, task_id, account, "revise", call)
    db.execute("""
        INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,kind,reserved_at,reserved_ms)
        SELECT id,%s,plan_version,checkpoint_version,%s,'revision',clock_timestamp(),%s FROM travel_tasks WHERE id=%s
    """, (call.event_id, call.event_id, milliseconds, task_id))


def settle_revision(db, task_id, event_id):
    row = db.execute("""
        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
        UPDATE travel_task_attempts SET settled_at=stamp.at,
            settled_ms=least(reserved_ms,greatest(0,ceil(extract(epoch FROM stamp.at-reserved_at)*1000)))::integer
        FROM stamp WHERE task_id=%s AND attempt_id=%s AND kind='revision' AND settled_at IS NULL
        RETURNING stamp.at <= reserved_at + reserved_ms * interval '1 millisecond' AS in_budget
    """, (task_id, event_id)).fetchone()
    if row is None:
        raise RuntimeError("Travel revision reservation unavailable")
    return row["in_budget"]


def apply_revision(workflow, db, account, request, call):
    row, preview = locked_employee_review(workflow, db, account, request, call.credential_version)
    require_editable(row, preview, call)
    deadline = db.execute("""
        SELECT floor(extract(epoch FROM reserved_at + reserved_ms * interval '1 millisecond' - clock_timestamp()) * 1000) AS ms
        FROM travel_task_attempts WHERE task_id=%s AND attempt_id=%s AND kind='revision' AND settled_at IS NULL
    """, (row["task_id"], call.event_id)).fetchone()
    if deadline is None or deadline["ms"] <= 0:
        raise HTTPException(409, "TRAVEL_REVISION_BUDGET")
    db.execute("SELECT set_config('statement_timeout',%s,true)", (f'{int(deadline["ms"])}ms',))
    actor = Caller(row["workspace"], account, "employee")
    prepared = workflow.prepare(actor, row["question"], resolve_dependencies=True,
                                selected_receipt=RECEIPT_TYPES[call.receipt_type], transaction=db)
    if prepared["status"] != "grounded":
        raise HTTPException(409, "TRAVEL_REVISION_EVIDENCE")
    row["draft_version"] += 1
    row["snapshot"] = draft_snapshot(prepared, row["draft_version"])
    row["digest"] = draft_digest(row)
    result = grounded_preview(workflow, db, row)
    version = advance_review_checkpoint(db, row["task_id"], call.expected_checkpoint_version, "draft_ready")
    db.execute("UPDATE travel_drafts SET snapshot=%s,digest=%s WHERE number=%s", (Json(row["snapshot"]), row["digest"], row["number"]))
    db.execute("UPDATE travel_task_drafts SET draft_version=%s WHERE task_id=%s", (row["draft_version"], row["task_id"]))
    return {**result, "checkpoint_version": version}


def revise_employee_draft(workflow, account, request, call):
    if call.receipt_type not in RECEIPT_TYPES:
        raise HTTPException(422, "Invalid travel receipt type")
    with write_transaction(workflow.database) as db:
        row, preview = locked_employee_review(workflow, db, account, request, call.credential_version)
        task_id = row["task_id"]
        if replayed_review_event(db, task_id, account, "revise", call):
            prior = db.execute("SELECT revision_outcome FROM travel_review_events WHERE task_id=%s AND event_id=%s",
                               (task_id, call.event_id)).fetchone()["revision_outcome"]
            if prior == "applied":
                return preview
            raise HTTPException(409, prior or "TRAVEL_REVISION_PENDING")
        require_editable(row, preview, call)
        reserve_revision(db, row, account, call)

    # Keep the reservation if the worker stops before the draft and settlement commit.
    failure = None
    with write_transaction(workflow.database) as db:
        try:
            with db.transaction():
                result = apply_revision(workflow, db, account, request, call)
                if not settle_revision(db, task_id, call.event_id):
                    raise HTTPException(409, "TRAVEL_REVISION_BUDGET")
        except (HTTPException, QueryCanceled) as error:
            settle_revision(db, task_id, call.event_id)
            failure = error if isinstance(error, HTTPException) else HTTPException(409, "TRAVEL_REVISION_BUDGET")
        outcome = "applied"
        if failure is not None:
            outcome = failure.detail if failure.status_code == 409 else "TRAVEL_REVIEW_STALE"
        db.execute("UPDATE travel_review_events SET revision_outcome=%s WHERE task_id=%s AND event_id=%s",
                   (outcome, task_id, call.event_id))
    if failure is not None:
        raise failure
    return result
