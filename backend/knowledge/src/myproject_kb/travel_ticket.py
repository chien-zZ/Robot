"""Credential-bound, extractive travel follow-up demonstration."""

import hashlib
import hmac
import json
import os
import re
from contextlib import contextmanager, nullcontext
from typing import Literal
from uuid import uuid4

import sqlalchemy as sa
from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.dialects.postgresql import insert

from .agent_trace import current_trace_id, record
from .db import write_transaction
from .documents import citation
from .http_contract import Caller, RunRequest
from .policy_answers import answer_policy_question
from .policy_receipts import INCOMPLETE, INCOMPLETE_TRIP, receipt_question_topics
from .runs_store import (
    RunStoreUnavailable,
    require_revision,
    travel_audit,
    travel_drafts,
    travel_tickets,
)
from .workflow import TOOL_FAILURES, reference, visible_evidence

WORKSPACE = "travel-demo"
PREFIX = "/v1/travel-ticket"
APPROVER = "approver"
IDENTITIES = {"employee-a": "employee", "employee-b": "employee", APPROVER: "approver"}
Action = Literal["confirm", "approve", "cancel"]


class Acknowledgment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


def credentials(service_token):
    tokens = {name: os.getenv(f"MYPROJECT_KB_TRAVEL_{name.upper().replace('-', '_')}_TOKEN", "") for name in IDENTITIES}
    if not any(tokens.values()):
        return {}
    values = [service_token, *tokens.values()]
    if len(set(values)) != len(values) or any(not re.fullmatch(r"[!-~]{24,256}", token) for token in values):
        raise ValueError("Configure three distinct travel demo credentials")
    return {name: f"Bearer {token}".encode("ascii") for name, token in tokens.items()}


def authenticate(request, tokens):
    values = request.headers.getlist("authorization")
    provided = values[0].encode("latin-1") if len(values) == 1 else b""
    matches = [name for name, token in tokens.items() if hmac.compare_digest(token, provided)]
    if not matches:
        raise HTTPException(401, "Travel demo authentication required", headers={"WWW-Authenticate": "Bearer"})
    principal = matches[0]
    return Caller(WORKSPACE, principal, IDENTITIES[principal])


def audit(db, actor, row, decision, outcome):
    request_id = current_trace_id() or uuid4().hex
    db.execute(travel_audit.insert().values(
        draft_number=row["number"] if row else None, request_id=request_id, workspace=actor.workspace,
        actor=actor.principal, subject=row["subject"] if row else None, decision=decision, outcome=outcome,
    ))
    db.info["travel_events"].append((outcome, request_id, row["number"] if row else None, decision))


@contextmanager
def business_transaction(engine):
    events = []
    with engine.begin() as db:
        db.info["travel_events"] = events
        try:
            yield db
        finally:
            db.info.pop("travel_events")
    for outcome, request_id, draft_number, decision in events:
        record("travel.ticket", outcome, request_id=request_id, draft_number=draft_number, decision=decision)


def number(prefix):
    return f"{prefix}-{uuid4().hex}"


def receipt_type(question):
    topics = receipt_question_topics(question)
    if len(topics) == 1 and topics[0] != INCOMPLETE_TRIP and not INCOMPLETE.search(question):
        return topics[0]
    return None


def preview_citations(sources):
    return [{key: value for key, value in citation(source).items() if key not in {"url", "source_url"}}
            for source in sources]


def draft_digest(row):
    content = {key: row[key] for key in ("number", "workspace", "subject", "snapshot")}
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()


def draft_snapshot(prepared, version):
    return {
        "checklist": prepared["checklist"], "evidence": [reference(source) for source in prepared["citations"]],
        "receipt": prepared["receipt"], "version": version,
    }


class Sandbox:
    def __init__(self, engine):
        self.engine = engine

    def lookup(self, operation_key):
        with self.engine.connect() as db:
            return db.execute(sa.select(travel_tickets).where(
                travel_tickets.c.operation_key == operation_key
            )).mappings().one_or_none()

    def deliver(self, row):
        with self.engine.begin() as db:
            db.execute(insert(travel_tickets).values(
                operation_key=row["operation_key"], number=number("TRV"),
                workspace=row["workspace"], subject=row["subject"], digest=row["digest"],
            ).on_conflict_do_nothing(index_elements=[travel_tickets.c.operation_key]))


def ticket_matches_draft(ticket, row):
    return ticket is not None and all(ticket[field] == row[field] for field in ("workspace", "subject", "digest"))


class TravelWorkflow:
    def __init__(self, database, engine):
        self.database = database
        self.engine = engine
        self.sandbox = Sandbox(engine)

    def create(self, actor, question):
        if actor.role != "employee":
            with business_transaction(self.engine) as db:
                require_revision(db, travel=True)
                audit(db, actor, None, "draft", "denied")
            raise HTTPException(403, "Employee access required")
        prepared = self.prepare(actor, question)
        return self.save_draft(actor, prepared)

    def prepare(self, actor, question, *, resolve_dependencies=False, selected_receipt=None, transaction=None):
        receipt = selected_receipt or receipt_type(question)
        if not receipt:
            return {"status": "clarification_required"}
        answer = answer_policy_question(
            self.database, actor.acl, question, None, None, None,
            require_receipt_rule=True, resolve_dependencies=resolve_dependencies, selected_receipt=selected_receipt,
            transaction=transaction,
        )
        if answer is None:
            return {"status": "insufficient_evidence"}
        checklist, sources = answer
        return {
            "status": "grounded", "receipt": receipt, "checklist": checklist.split("\n\n"),
            "citations": preview_citations(sources),
        }

    def save_draft(self, actor, prepared, *, operation_key=None, question=None, transaction=None):
        with nullcontext(transaction) if transaction is not None else business_transaction(self.engine) as db:
            require_revision(db, travel=True)
            if actor.role != "employee":
                raise HTTPException(403, "Employee access required")
            if prepared["status"] != "grounded":
                audit(db, actor, None, "draft", prepared["status"])
                return prepared
            snapshot = draft_snapshot(prepared, 1)
            sources = visible_evidence(self.database, actor.acl, snapshot["evidence"], scope_question=question)
            if not sources or (operation_key and preview_citations(sources) != prepared["citations"]):
                audit(db, actor, None, "draft", "insufficient_evidence")
                return {"status": "insufficient_evidence"}
            if operation_key:
                existing = db.execute(sa.select(travel_drafts).where(
                    travel_drafts.c.operation_key == operation_key
                ).with_for_update()).mappings().one_or_none()
                if existing:
                    if (existing["workspace"], existing["subject"]) != actor.acl or existing["snapshot"] != snapshot or existing["status"] != "draft":
                        raise HTTPException(409, "Draft binding or state changed")
                    return self.preview(existing, sources)
            row = {
                "number": number("TRD"), "workspace": actor.workspace, "subject": actor.principal,
                "snapshot": snapshot,
            }
            digest = draft_digest(row)
            row.update(digest=digest, status="draft", operation_key=operation_key or uuid4().hex)
            db.execute(travel_drafts.insert().values(**row))
            audit(db, actor, row, "draft", "draft")
        return self.preview(row, sources)

    def transition(self, actor, draft_number, action, digest=None):
        with business_transaction(self.engine) as db:
            require_revision(db, travel=True)
            row = db.execute(sa.select(travel_drafts).where(
                travel_drafts.c.number == draft_number, travel_drafts.c.workspace == actor.workspace,
            ).with_for_update()).mappings().one_or_none()
            if row is None or not self.permitted(actor, row, action):
                audit(db, actor, row, action, "denied")
                error = 404
            else:
                row = dict(row)
                sources = self.evidence(actor, row)
                error = self.decide(db, actor, row, sources, action, digest)
        if error:
            raise HTTPException(error, "Travel draft unavailable" if error == 404 else "Draft acknowledgment or state changed")
        response = self.preview(row, sources)
        if response["status"] == "pending":
            return self.reconcile(actor, row, response, allow_write=action in ("approve", "confirm"))
        return response

    def permitted(self, actor, row, action):
        if actor.role == "employee":
            return actor.principal == row["subject"] and action != "approve"
        return action in ("approve", "result") and row["status"] not in ("draft", "cancelled")

    def decide(self, db, actor, row, sources, action, digest):
        if sources is None:
            audit(db, actor, row, action, "denied")
            return 404
        status = row["status"]
        if action != "result" and (digest != row["digest"] or status == "cancelled"):
            audit(db, actor, row, action, "conflict")
            return 409
        transitions = {"confirm": ("draft", "confirmed"), "approve": ("confirmed", "pending")}
        if action in transitions and status == transitions[action][0]:
            status = transitions[action][1]
        if action == "cancel":
            if status not in ("draft", "confirmed"):
                audit(db, actor, row, action, "conflict")
                return 409
            status = "cancelled"
        if status != row["status"]:
            self.update(db, row, status)
        audit(db, actor, row, action, status)
        return None

    def update(self, db, row, status, ticket_number=None):
        db.execute(travel_drafts.update().where(travel_drafts.c.number == row["number"]).values(
            status=status, ticket_number=ticket_number
        ))
        row.update(status=status, ticket_number=ticket_number)

    def evidence(self, actor, row, *, executing=False):
        acl = (row["workspace"], row["subject"])
        refs = row["snapshot"]["evidence"]
        sources = visible_evidence(self.database, acl, refs)
        if (
            executing and actor.principal != APPROVER
            and visible_evidence(self.database, (row["workspace"], APPROVER), refs) is None
        ):
            return None
        if sources is not None and actor.acl != acl:
            return visible_evidence(self.database, actor.acl, refs)
        return sources

    def reconcile(self, actor, row, response, *, allow_write):
        ticket, outcome = self.deliver(actor, row, allow_write)
        with business_transaction(self.engine) as db:
            row = dict(db.execute(sa.select(travel_drafts).where(
                travel_drafts.c.number == row["number"]
            ).with_for_update()).mappings().one())
            denied = outcome == "denied" or self.evidence(actor, row) is None
            if not denied and ticket is not None and row["status"] == "pending":
                self.update(db, row, "delivered", ticket["number"])
            audit(db, actor, row, "reconcile", "denied" if denied else outcome)
        if denied:
            raise HTTPException(404, "Travel draft unavailable")
        response["status"] = row["status"]
        response["ticket_number"] = row["ticket_number"]
        return response

    def deliver(self, actor, row, allow_write):
        key = row["operation_key"]
        try:
            ticket = self.sandbox.lookup(key)
            recovered = ticket is not None
            if ticket is None and allow_write:
                with write_transaction(self.database):
                    if self.evidence(actor, row, executing=True) is None:
                        return None, "denied"
                    self.sandbox.deliver(row)
                ticket = self.sandbox.lookup(key)
        except (TimeoutError, sa.exc.SQLAlchemyError):
            ticket = None
        if ticket_matches_draft(ticket, row):
            return ticket, "recovered" if recovered else "delivered"
        return None, "pending"

    def preview(self, row, sources):
        return {
            "draft_number": row["number"], "status": row["status"], "digest": row["digest"],
            "checklist": row["snapshot"]["checklist"],
            "citations": preview_citations(sources),
            "ticket_number": row.get("ticket_number"),
        }


def register(app, database, store, tokens):
    if not tokens:
        return
    workflow = TravelWorkflow(database, store.engine) if store is not None else None

    def caller(request: Request):
        return authenticate(request, tokens)

    caller_dependency = Depends(caller)

    def invoke(method, *args):
        try:
            if workflow is None:
                raise RunStoreUnavailable
            return getattr(workflow, method)(*args)
        except (sa.exc.SQLAlchemyError, *TOOL_FAILURES):
            raise HTTPException(503, "Travel workflow unavailable") from None

    @app.post(PREFIX)
    def create(payload: RunRequest, actor: Caller = caller_dependency):
        return invoke("create", actor, payload.request.strip())

    @app.post(PREFIX + "/{draft_number}/{action}")
    def transition(draft_number: str, action: Action, payload: Acknowledgment, actor: Caller = caller_dependency):
        return invoke("transition", actor, draft_number, action, payload.digest)

    @app.get(PREFIX + "/{draft_number}")
    def result(draft_number: str, actor: Caller = caller_dependency):
        return invoke("transition", actor, draft_number, "result")
