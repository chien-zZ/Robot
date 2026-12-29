"""Assigned Web approval with a separately committed sandbox ticket."""

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError

from .db import connect, write_transaction
from .travel_review import (
    DRAFT_REVIEW_LOCKS, advance_review_checkpoint, grounded_preview, record_review_event,
    replayed_review_event, require_exact_review, require_valid_draft, review_draft_query,
)
from .travel_ticket import ticket_matches_draft


def has_confirmation(db, row, checkpoint, version, digest):
    return db.execute("""
        SELECT 1 FROM travel_review_events WHERE task_id=%s AND actor_id=%s AND action='confirm'
          AND expected_checkpoint_version=%s AND draft_version=%s AND draft_digest=%s
    """, (row["task_id"], row["subject"], checkpoint - 1, version, digest)).fetchone() is not None


def can_review_confirmation(db, row):
    checkpoint = row["checkpoint_version"] - int(row["status"] in ("pending", "delivered"))
    return has_confirmation(db, row, checkpoint, row["draft_version"], row["digest"])


def approval_inbox(workflow, account, limit, cursor):
    query = review_draft_query(assigned=True) + """
        AND d.number>%s AND d.status='confirmed' AND t.status='waiting_confirmation'
        AND t.budget_active_limit_ms IS NOT NULL AND r.status IN ('completed','interrupted') ORDER BY d.number
    """
    items = []
    with connect(workflow.database, readonly=True) as db, db.cursor(name="travel_approval_inbox") as candidates:
        for row in candidates.execute(query, (account, cursor or "")):
            try:
                require_valid_draft(row)
                if not can_review_confirmation(db, row):
                    continue
                preview = grounded_preview(workflow, db, row, approver=account)
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                continue
            if len(items) == limit:
                return {"items": items, "next_cursor": items[-1]["draft_number"]}
            items.append({key: preview[key] for key in ("draft_number", "receipt_type", "draft_version", "checkpoint_version")})
    return {"items": items, "next_cursor": None}


def assigned_review(workflow, db, account, number, *, credential=None):
    query = review_draft_query(assigned=True) + " AND d.number=%s"
    row = db.execute(query + (DRAFT_REVIEW_LOCKS if credential is not None else ""), (account, number)).fetchone()
    require_valid_draft(row)
    if credential is not None and row["credential_version"] != credential:
        raise HTTPException(401, "Travel session unavailable")
    return row, grounded_preview(workflow, db, row, approver=account)


def approval_detail(workflow, account, number):
    with connect(workflow.database, readonly=True) as db:
        row, preview = assigned_review(workflow, db, account, number)
        if row["status"] not in ("confirmed", "pending", "delivered") or not can_review_confirmation(db, row):
            raise HTTPException(404, "Travel draft unavailable")
        return preview


def deliver_approved_draft(workflow, account, call):
    # Keep assignment and evidence stable while the sandbox commits independently.
    with write_transaction(workflow.database) as db:
        row, preview = assigned_review(workflow, db, account, call.draft_number, credential=call.credential_version)
        if row["status"] != "pending" or not replayed_review_event(db, row["task_id"], account, "approve", call):
            raise HTTPException(409, "TRAVEL_REVIEW_STATE_CONFLICT")
        if ((row["checkpoint_version"], row["draft_version"], row["digest"]) !=
                (call.expected_checkpoint_version + 1, call.draft_version, call.digest) or not can_review_confirmation(db, row)):
            raise HTTPException(409, "TRAVEL_REVIEW_STALE")
        try:
            workflow.sandbox.deliver(row)
            ticket = workflow.sandbox.lookup(row["operation_key"])
        except (TimeoutError, SQLAlchemyError):
            return preview
        if not ticket_matches_draft(ticket, row):
            return preview
        db.execute("UPDATE travel_drafts SET status='delivered',ticket_number=%s WHERE number=%s", (ticket["number"], row["number"]))
        db.execute("UPDATE travel_tasks SET stop_reason='ticket_delivered' WHERE id=%s", (row["task_id"],))
        return {**preview, "status": "delivered", "ticket_number": ticket["number"]}


def approve_draft(workflow, account, call):
    with write_transaction(workflow.database) as db:
        row, preview = assigned_review(workflow, db, account, call.draft_number, credential=call.credential_version)
        task = row["task_id"]
        if replayed_review_event(db, task, account, "approve", call):
            return preview
        if row["status"] == "draft" and not has_confirmation(db, row, call.expected_checkpoint_version, call.draft_version, call.digest):
            raise HTTPException(404, "Travel draft unavailable")
        require_exact_review(row, call)
        if preview["read_only"]:
            raise HTTPException(409, "TRAVEL_REVIEW_READ_ONLY")
        if row["status"] != "confirmed" or not can_review_confirmation(db, row):
            raise HTTPException(409, "TRAVEL_REVIEW_STATE_CONFLICT")
        advance_review_checkpoint(db, task, call.expected_checkpoint_version, "approval_write_unknown")
        db.execute("UPDATE travel_drafts SET status='pending' WHERE number=%s", (row["number"],))
        record_review_event(db, task, account, "approve", call)
    return deliver_approved_draft(workflow, account, call)
