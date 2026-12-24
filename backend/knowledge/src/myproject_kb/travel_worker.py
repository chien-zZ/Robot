"""Private worker operations for a server-bound, durable travel task."""

import hashlib
import hmac
import json
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from sqlalchemy.exc import SQLAlchemyError

from .db import WRITE_LOCK_SQL
from .http_contract import Caller
from .policy_receipts import RECEIPT_TYPES
from .travel_approval import approval_detail, approval_inbox, approve_draft
from .travel_review import ReviewEvent, act_on_employee_draft, review_employee_draft
from .travel_revision import revise_employee_draft
from .travel_ticket import business_transaction, receipt_type
from .workflow import TOOL_FAILURES, reference

STEPS = {"classify_receipt": "classify", "resolve_policy": "evidence", "create_draft": "draft"}


class TravelCall(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    task_id: str
    plan_version: int = Field(ge=1, le=2147483647)
    checkpoint_version: int = Field(ge=1, le=2147483647)
    step_id: str
    tool: str
    operation_key: str
    attempt_id: UUID
    inputs: dict


class DraftReviewCall(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    tool: Literal["review_draft"]


class DraftMutationCall(ReviewEvent):
    credential_version: int = Field(alias="credentialVersion", ge=0, le=2147483647)


class DraftActionCall(DraftMutationCall):
    tool: Literal["confirm_draft", "withdraw_draft"]


class DraftRevisionCall(DraftMutationCall):
    tool: Literal["revise_draft"]
    receipt_type: str = Field(alias="receiptType")


DraftNumber = Annotated[str, Field(pattern=r"^TRD-[0-9a-f]{32}$")]


class ApprovalInboxCall(DraftReviewCall):
    tool: Literal["approval_inbox"]
    limit: int = Field(ge=1, le=50)
    cursor: DraftNumber | None


class ApprovalDetailCall(DraftReviewCall):
    tool: Literal["approval_detail"]
    draft_number: DraftNumber = Field(alias="draftNumber")


class ApproveDraftCall(DraftMutationCall):
    tool: Literal["approve_draft"]
    draft_number: DraftNumber = Field(alias="draftNumber")


approval_calls = (ApprovalInboxCall, ApprovalDetailCall, ApproveDraftCall)
travel_call = TypeAdapter(TravelCall | DraftReviewCall | DraftActionCall | DraftRevisionCall |
                          ApprovalInboxCall | ApprovalDetailCall | ApproveDraftCall)


def require(condition):
    if not condition:
        raise HTTPException(403, "Travel operation denied")


def validate_identifier(value):
    try:
        require(str(UUID(value)) == value)
    except (TypeError, ValueError, AttributeError):
        raise HTTPException(422, "Invalid task identifiers") from None


def current_question(db, account, request, version):
    row = db.exec_driver_sql("""
        SELECT coalesce(t.case_question,r.question) AS question FROM web_requests r
        JOIN console_accounts a ON a.id::text = r.account_id
        JOIN travel_tasks t ON t.id=(r.account_id || ':' || r.id)
        WHERE r.account_id = %s AND r.id = %s AND r.attempt = %s AND r.status = 'running'
        AND r.mode = 'travel_draft' AND a.status = 'active' AND NOT a.must_change_password
        FOR SHARE OF a, r
    """, (account, request, version)).mappings().first()
    require(row is not None)
    return row["question"]


def classification(question):
    receipt = receipt_type(question)
    return {"status": "classified", "receipt": receipt} if receipt else {"status": "clarification_required"}


def employee_binding(db, account):
    # Keep the grant and both account rows stable until the draft transaction finishes.
    binding = db.exec_driver_sql("""
        SELECT workspace, grant_id FROM active_console_travel_bindings WHERE employee_id = %s FOR SHARE
    """, (account,)).mappings().first()
    require(binding is not None)
    return Caller(binding["workspace"], account, "employee"), str(binding["grant_id"])


def guard_checkpoint(db, call, actor, grant):
    row = db.exec_driver_sql("""
        SELECT 1 FROM travel_tasks t JOIN travel_task_steps s ON s.task_id=t.id
        WHERE t.id=%s AND t.checkpoint_version=%s AND t.plan_version=%s AND t.workspace=%s AND t.grant_id=%s
          AND t.status=%s AND s.step_id=%s AND s.attempt_id=%s AND s.operation_key=%s AND s.result IS NULL
          AND (%s='classify' OR EXISTS (
            SELECT 1 FROM travel_task_steps prior WHERE prior.task_id=t.id AND prior.step_id=%s
              AND (prior.result->>'status'=%s OR (prior.step_id='classify' AND prior.result->>'status'='clarification_required'
                AND EXISTS (SELECT 1 FROM travel_resume_events e WHERE (e.task_id,e.plan_version)=(t.id,t.plan_version))))
          )) FOR UPDATE OF t
    """, (call.task_id, call.checkpoint_version, call.plan_version, actor.workspace, grant,
          "waiting_reconciliation" if call.step_id == "draft" else "running", call.step_id, call.attempt_id,
          call.operation_key, call.step_id, "classify" if call.step_id == "evidence" else "evidence",
          "classified" if call.step_id == "evidence" else "grounded")).first()
    require(row is not None)


def require_active_attempt(db, call):
    row = db.exec_driver_sql("""
        SELECT 1 FROM travel_tasks t WHERE t.id=%s AND (
            t.budget_active_limit_ms IS NULL OR EXISTS (
                SELECT 1 FROM travel_task_attempts a WHERE a.task_id=t.id AND a.attempt_id=%s
                  AND a.kind='tool' AND a.plan_version=t.plan_version AND a.checkpoint_version=t.checkpoint_version-1
                  AND a.execution_owner=t.execution_owner AND a.step_id=%s AND a.operation_key=%s
                  AND a.settled_at IS NULL AND t.execution_expires_at > clock_timestamp()
                  AND a.reserved_at + a.reserved_ms * interval '1 millisecond' > clock_timestamp()
            )
        )
    """, (call.task_id, call.attempt_id, call.step_id, call.operation_key)).first()
    require(row is not None)


def complete_checkpoint(db, call, data):
    status = data["status"]
    state, reason = {
        "classified": ("running", None), "grounded": ("running", None),
        "clarification_required": ("waiting_input", "receipt_details_required"),
        "insufficient_evidence": ("insufficient_evidence", "missing_policy_evidence"),
        "draft": ("waiting_confirmation", "draft_ready"),
    }[status]
    result = {"status": status}
    if status == "classified":
        result["receipt"] = data["receipt"]
    if status == "grounded":
        result["evidence_refs"] = [reference(item) for item in data["citations"]]
    if status == "draft":
        linked = db.exec_driver_sql("""
            INSERT INTO travel_task_drafts(task_id,draft_number,draft_version)
            SELECT %s, number, (snapshot->>'version')::integer FROM travel_drafts WHERE number=%s
        """, (call.task_id, data["draft_number"]))
        require(linked.rowcount == 1)
    db.exec_driver_sql("UPDATE travel_task_steps SET result=%s::jsonb WHERE task_id=%s AND step_id=%s",
                       (json.dumps(result), call.task_id, call.step_id))
    changed = db.exec_driver_sql("""
        UPDATE travel_tasks SET status=%s, stop_reason=%s, checkpoint_version=checkpoint_version+1
        WHERE id=%s AND checkpoint_version=%s
    """, (state, reason, call.task_id, call.checkpoint_version))
    require(changed.rowcount == 1)


class TravelWorker:
    def __init__(self, workflow, signing_key):
        if not isinstance(signing_key, bytes) or len(signing_key) < 32:
            raise ValueError("Travel workers require a private signing key")
        self.workflow = workflow
        self.signing_key = signing_key

    def proof(self, call, actor, grant, question, evidence):
        # A later frame can run on a different worker in the same trusted pool.
        parts = [call.task_id, call.plan_version, actor.acl, grant, question, evidence]
        payload = json.dumps(parts, sort_keys=True, allow_nan=False).encode()
        return hmac.digest(self.signing_key, payload, "sha256").hex()

    def run(self, account, request, call):
        validate_identifier(account)
        validate_identifier(request)
        require(call.task_id == f"{account}:{request}" and STEPS.get(call.tool) == call.step_id)
        material = json.dumps(["travel", call.task_id, call.step_id], separators=(",", ":"))
        require(call.operation_key == hashlib.sha256(material.encode()).hexdigest()[:32])
        with business_transaction(self.workflow.engine) as db:
            if call.tool == "create_draft":
                db.exec_driver_sql(WRITE_LOCK_SQL)
            question = current_question(db, account, request, call.plan_version)
            actor, grant = employee_binding(db, account)
            guard_checkpoint(db, call, actor, grant)
            require_active_attempt(db, call)
            result = self.execute(db, call, actor, grant, question)
            require_active_attempt(db, call)
            complete_checkpoint(db, call, result)
        return result

    def execute(self, db, call, actor, grant, question):
        selection = db.exec_driver_sql("""
            SELECT receipt_type FROM travel_resume_events WHERE task_id=%s AND plan_version=%s
        """, (call.task_id, call.plan_version)).scalar_one_or_none()
        receipt = RECEIPT_TYPES[selection] if selection else None
        classified = {"status": "classified", "receipt": receipt} if receipt else classification(question)
        resolved_question = [question, selection] if selection else question
        if call.tool == "classify_receipt":
            require(call.inputs == {"question": question})
            return classified
        if call.tool == "resolve_policy":
            require(call.inputs == {"question": question, "classify": classified})
            prepared = self.workflow.prepare(actor, question, resolve_dependencies=True, selected_receipt=receipt)
            if prepared["status"] == "grounded":
                prepared["proof"] = self.proof(call, actor, grant, resolved_question, prepared)
            return prepared
        require(set(call.inputs) == {"evidence"} and isinstance(call.inputs["evidence"], dict))
        prepared = dict(call.inputs["evidence"])
        proof = prepared.pop("proof", None)
        require(isinstance(proof, str) and proof.isascii())
        require(hmac.compare_digest(proof, self.proof(call, actor, grant, resolved_question, prepared)))
        return self.workflow.save_draft(actor, prepared, operation_key=call.operation_key, question=question, transaction=db)


def employee_request(workflow, account, request, call):
    validate_identifier(account)
    validate_identifier(request)
    if isinstance(call, DraftReviewCall):
        return review_employee_draft(workflow, account, request)
    if isinstance(call, DraftRevisionCall):
        return revise_employee_draft(workflow, account, request, call)
    return act_on_employee_draft(workflow, account, request, call)


def approver_request(workflow, account, request, call):
    require(request is None)
    validate_identifier(account)
    if isinstance(call, ApprovalInboxCall):
        return approval_inbox(workflow, account, call.limit, call.cursor)
    if isinstance(call, ApprovalDetailCall):
        return approval_detail(workflow, account, call.draft_number)
    return approve_draft(workflow, account, call)


def travel_response(worker, header, body):
    tool = None
    try:
        call = travel_call.validate_json(body)
        tool = call.tool if call.tool in STEPS or not isinstance(call, TravelCall) else None
        require(worker is not None and set(header) == {"id", "travel", "account_id", "request_id"})
        account, request = header["account_id"], header["request_id"]
        if isinstance(call, TravelCall):
            data = worker.run(account, request, call)
        elif isinstance(call, approval_calls):
            data = approver_request(worker.workflow, account, request, call)
        else:
            data = employee_request(worker.workflow, account, request, call)
        return 200, {"tool": tool, "ok": True, "data": data, "error": None}
    except (ValidationError, HTTPException) as error:
        status = error.status_code if isinstance(error, HTTPException) else 422
        code = "WRITE_NOT_APPLIED" if tool == "create_draft" else "TRAVEL_DENIED"
        if tool is not None and tool not in STEPS:
            if status == 409:
                code = error.detail
            if status == 404:
                code = "TRAVEL_DRAFT_NOT_FOUND"
            if status == 401:
                code = "TRAVEL_SESSION_EXPIRED"
    except (SQLAlchemyError, TypeError, AttributeError, *TOOL_FAILURES):
        status = 503
        code = "UNKNOWN_WRITE" if tool == "create_draft" else "TRAVEL_UNAVAILABLE"
    return status, {"tool": tool, "ok": False, "data": None, "error": {"code": code, "message": "差旅操作未完成。"}}
