"""Employee review of an authoritative, grounded Web travel draft."""

import hashlib
import json
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .db import connect, write_transaction
from .policy_receipts import RECEIPT_TYPES
from .travel_ticket import draft_digest
from .workflow import visible_evidence


class ReviewEvent(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    event_id: UUID = Field(alias="eventId")
    expected_checkpoint_version: int = Field(alias="expectedCheckpointVersion", ge=0, le=2147483647)
    draft_version: int = Field(alias="draftVersion", ge=1, le=2147483647)
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


def review_draft_query(*, assigned=False):
    actor = "b.approver_id" if assigned else "b.employee_id"
    return f"""
        SELECT d.*, t.id AS task_id, ref.draft_version, t.checkpoint_version, t.budget_active_limit_ms,
            t.status AS task_status, r.status AS request_status, coalesce(t.case_question,r.question) AS question, a.credential_version
        FROM travel_tasks t
        JOIN active_console_travel_bindings b ON (t.account_id,t.grant_id,t.workspace)=(b.employee_id,b.grant_id,b.workspace)
        JOIN console_accounts a ON a.id={actor}
        JOIN web_requests r ON (r.account_id,r.id)=(t.account_id::text,t.request_id::text)
            AND r.mode='travel_draft' AND r.attempt=t.plan_version
        JOIN travel_task_drafts ref ON ref.task_id=t.id
        JOIN travel_drafts d ON (d.number,d.workspace,d.subject)=(ref.draft_number,t.workspace,t.account_id::text)
        WHERE a.id=%s
    """


def require_valid_draft(row):
    if row is None or row["snapshot"].get("version") != row["draft_version"] or row["digest"] != draft_digest(row):
        raise HTTPException(404, "Travel draft unavailable")


DRAFT_REVIEW_LOCKS = " FOR SHARE OF b,r,a FOR UPDATE OF t,ref,d"


def load_employee_draft(db, account, request, *, lock=False):
    query = review_draft_query() + " AND t.request_id=%s"
    row = db.execute(query + (DRAFT_REVIEW_LOCKS if lock else ""), (account, request)).fetchone()
    require_valid_draft(row)
    return row


def review_is_read_only(row):
    return (row["budget_active_limit_ms"] is None or row["task_status"] != "waiting_confirmation"
            or row["request_status"] not in ("completed", "interrupted") or row["status"] not in ("draft", "confirmed"))


def grounded_preview(workflow, db, row, *, approver=None):
    snapshot = row["snapshot"]
    receipt_type = next((code for code, label in RECEIPT_TYPES.items() if label == snapshot["receipt"]), None)
    sources = visible_evidence(workflow.database, (row["workspace"], row["subject"]), snapshot["evidence"],
                               scope_question=row["question"], transaction=db)
    if sources and approver is not None:
        sources = visible_evidence(workflow.database, (row["workspace"], approver), snapshot["evidence"],
                                   scope_question=row["question"], transaction=db)
    if not sources or receipt_type is None:
        raise HTTPException(404, "Travel draft unavailable")
    return {
        **workflow.preview(row, sources), "receipt_type": receipt_type,
        "draft_version": row["draft_version"], "checkpoint_version": row["checkpoint_version"],
        "read_only": review_is_read_only(row),
    }


def locked_employee_review(workflow, db, account, request, credential_version):
    row = load_employee_draft(db, account, request, lock=True)
    if row["credential_version"] != credential_version:
        raise HTTPException(401, "Travel session unavailable")
    return row, grounded_preview(workflow, db, row)


def review_employee_draft(workflow, account, request):
    with connect(workflow.database, readonly=True) as db:
        return grounded_preview(workflow, db, load_employee_draft(db, account, request))


def event_fingerprint(event):
    fields = event.model_dump(mode="json", exclude={"event_id", "tool", "credential_version"})
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def replayed_review_event(db, task_id, account, action, event):
    prior = db.execute("""
        SELECT actor_id::text AS actor_id,action,payload_fingerprint FROM travel_review_events WHERE task_id=%s AND event_id=%s
    """, (task_id, event.event_id)).fetchone()
    if prior is None:
        return False
    if (prior["actor_id"], prior["action"], prior["payload_fingerprint"]) != (account, action, event_fingerprint(event)):
        raise HTTPException(409, "TRAVEL_REVIEW_EVENT_CONFLICT")
    return True


def record_review_event(db, task_id, account, action, event):
    db.execute("""
        INSERT INTO travel_review_events(task_id,event_id,actor_id,action,expected_checkpoint_version,
            draft_version,draft_digest,payload_fingerprint) VALUES (%s,%s,%s,%s,%s,%s,%s,%s)
    """, (task_id, event.event_id, account, action, event.expected_checkpoint_version,
          event.draft_version, event.digest, event_fingerprint(event)))


def require_exact_review(row, event):
    if (row["checkpoint_version"], row["draft_version"], row["digest"]) != (
        event.expected_checkpoint_version, event.draft_version, event.digest,
    ):
        raise HTTPException(409, "TRAVEL_REVIEW_STALE")


def advance_review_checkpoint(db, task_id, expected, reason):
    updated = db.execute("""
        UPDATE travel_tasks SET checkpoint_version=checkpoint_version+1,stop_reason=%s
        WHERE id=%s AND checkpoint_version=%s RETURNING checkpoint_version
    """, (reason, task_id, expected)).fetchone()
    if updated is None:
        raise HTTPException(409, "TRAVEL_REVIEW_STALE")
    return updated["checkpoint_version"]


def act_on_employee_draft(workflow, account, request, call):
    action = call.tool.removesuffix("_draft")
    previous, target, reason = {
        "confirm": ("draft", "confirmed", "employee_confirmed"), "withdraw": ("confirmed", "draft", "draft_ready"),
    }[action]
    with write_transaction(workflow.database) as db:
        row, preview = locked_employee_review(workflow, db, account, request, call.credential_version)
        if replayed_review_event(db, row["task_id"], account, action, call):
            return preview
        require_exact_review(row, call)
        if preview["read_only"]:
            raise HTTPException(409, "TRAVEL_REVIEW_READ_ONLY")
        if row["status"] != previous:
            raise HTTPException(409, "TRAVEL_REVIEW_STATE_CONFLICT")
        version = advance_review_checkpoint(db, row["task_id"], call.expected_checkpoint_version, reason)
        db.execute("UPDATE travel_drafts SET status=%s WHERE number=%s", (target, row["number"]))
        record_review_event(db, row["task_id"], account, action, call)
        return {**preview, "checkpoint_version": version, "status": target}
