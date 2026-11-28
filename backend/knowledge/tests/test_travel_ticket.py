"""Versioned synthetic evaluation of the travel API and persisted delivery."""

import json
import os
import sqlite3
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import wraps
from pathlib import Path
from time import perf_counter

import pytest
import sqlalchemy as sa
from conftest import TOKEN
from fastapi.testclient import TestClient
from test_policy_answers import CASES, POLICY
from test_service import claims, upload

from myproject_kb.api import create_app
from myproject_kb.db import write_transaction
from myproject_kb.runs_store import (
    require_revision,
    run_engine,
    travel_audit,
    travel_drafts,
    travel_tickets,
)
from myproject_kb.travel_ticket import IDENTITIES, PREFIX, WORKSPACE, Sandbox

LOST = [case for case in CASES if case["id"].startswith("lost-")]
QUESTION = LOST[0]["question"]


def auth(actor):
    return {"Authorization": f"Bearer synthetic-travel-{actor}-only"}


@pytest.fixture
def demo(database, monkeypatch):
    url = os.getenv("MYPROJECT_KB_TRAVEL_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set MYPROJECT_KB_TRAVEL_TEST_DATABASE_URL to a migrated disposable PostgreSQL database")
    monkeypatch.setenv("MYPROJECT_KB_RUN_DATABASE_URL", url)
    for actor in IDENTITIES:
        name = actor.upper().replace("-", "_")
        monkeypatch.setenv(f"MYPROJECT_KB_TRAVEL_{name}_TOKEN", auth(actor)["Authorization"].removeprefix("Bearer "))
    engine = run_engine()
    try:
        with engine.connect() as db:
            require_revision(db, travel=True)
        yield lambda: TestClient(create_app(database, TOKEN)), engine
    finally:
        engine.dispose()


def seed(client, content=POLICY, filename="travel.md", workspace=WORKSPACE):
    response = upload(client, filename, content.encode(), headers=claims(workspace=workspace))
    assert response.status_code == 200, response.text
    return response.json()["id"]


def draft(client, question=QUESTION, actor="employee-a"):
    response = client.post(PREFIX, json={"request": question}, headers=auth(actor))
    assert response.status_code == 200, response.text
    return response.json()


def action(client, preview, step, actor="employee-a", **headers):
    return client.post(f"{PREFIX}/{preview['draft_number']}/{step}", json={"digest": preview["digest"]},
                       headers={**auth(actor), **headers})


def persisted(engine, preview):
    with engine.connect() as db:
        row = db.execute(sa.select(travel_drafts).where(
            travel_drafts.c.number == preview["draft_number"]
        )).mappings().one()
        tickets = db.execute(sa.select(travel_tickets).where(
            travel_tickets.c.operation_key == row["operation_key"]
        )).mappings().all()
        events = db.execute(sa.select(travel_audit).where(
            travel_audit.c.draft_number == row["number"]
        ).order_by(travel_audit.c.id)).mappings().all()
    return row, tickets, events


def metric(case, started, outcome="pass", **checks):
    print(json.dumps({"evaluation_version": "travel-ticket-v1", "case": case, "outcome": outcome,
                      "latency_ms": round((perf_counter() - started) * 1000, 2), **checks}))


def evaluated(case_id):
    def decorate(test):
        @wraps(test)
        def run(**fixtures):
            started = perf_counter()
            try:
                return test(**fixtures)
            except Exception:
                metric(fixtures.get("case", {}).get("id", case_id), started, outcome="fail")
                raise
        return run
    return decorate


def test_failed_evaluation_reports_case_without_unverified_checks(capsys):
    @evaluated("synthetic-failure")
    def failing_case():
        raise AssertionError

    with pytest.raises(AssertionError):
        failing_case()
    event = json.loads(capsys.readouterr().out)
    assert event["case"] == "synthetic-failure"
    assert event["outcome"] == "fail" and "citations_checked" not in event


@pytest.mark.parametrize("case", LOST, ids=[case["id"] for case in LOST])
@evaluated("grounded-delivery")
def test_grounded_delivery(demo, case):
    connect, engine = demo
    with connect() as client:
        source = seed(client)
        started = perf_counter()
        preview = draft(client, case["question"])
        assert preview["status"] == "draft"
        assert [item["ordinal"] for item in preview["citations"]] == case["ordinals"]
        assert all(item["document_id"] == source for item in preview["citations"])
        assert all({"text", "line_start", "line_end"} <= item.keys() and not {"url", "source_url"} & item.keys()
                   for item in preview["citations"])
        body = "\n".join(preview["checklist"])
        assert all(fragment in body for fragment in case["fragments"])
        assert not any(fragment in body for fragment in case["excluded"])
        assert action(client, preview, "confirm").json()["status"] == "confirmed"
        with ThreadPoolExecutor(max_workers=4) as workers:
            actions = [workers.submit(action, client, preview, step, actor) for step, actor in
                       [("approve", "approver"), ("confirm", "employee-a")] * 2]
            responses = [future.result() for future in actions]
        assert all(response.status_code == 200 for response in responses)
        delivered = action(client, preview, "confirm").json()
        stored, tickets, events = persisted(engine, preview)
        assert len(tickets) == 1
        assert delivered["ticket_number"] == stored["ticket_number"] == tickets[0]["number"]
        assert delivered["ticket_number"].startswith("TRV-")
        assert {response.json()["ticket_number"] for response in responses} <= {None, tickets[0]["number"]}
        assert any(event["actor"] == "approver" and event["outcome"] == "pending" for event in events)
        metric(case["id"], started, citation_ordinals=case["ordinals"], citations_checked=True, tickets=1)


@evaluated("clarification-conflict-workspace-and-cancel")
def test_clarification_conflict_cancel_and_workspace(demo):
    connect, engine = demo
    with connect() as client:
        started = perf_counter()
        seed(client, workspace="outside-demo")
        assert draft(client)["status"] == "insufficient_evidence"
        assert draft(client, "差旅票据丢了，怎么报销？") == {"status": "clarification_required"}
        assert draft(client, QUESTION + "差旅行程凭证不完整。") == {"status": "clarification_required"}
        conflicting = seed(client, POLICY.replace("订票记录", "额外说明"), "conflicting.md")
        seed(client)
        assert draft(client) == {"status": "insufficient_evidence"}
        preview = draft(client, LOST[1]["question"], "employee-b")
        assert preview["status"] == "insufficient_evidence"
    with connect() as client:
        # Reuse the same knowledge fixture after removing the conflicting document.
        assert client.delete(f"/v1/documents/{conflicting}", headers=claims(workspace=WORKSPACE)).status_code == 204
        preview = draft(client, actor="employee-b")
        assert action(client, preview, "cancel", "employee-b").json()["status"] == "cancelled"
        assert action(client, preview, "confirm", "employee-b").status_code == 409
        assert not persisted(engine, preview)[1]
        metric("clarification-conflict-workspace-and-cancel", started, tickets=0)


@evaluated("identity-revocation")
def test_identity_and_evidence_revocation(demo, database):
    connect, engine = demo
    with connect() as client:
        source = seed(client)
        started = perf_counter()
        anonymous = client.post(PREFIX, json={"request": QUESTION})
        assert anonymous.status_code == 401 and anonymous.headers["Cache-Control"] == "no-store"
        assert client.post(PREFIX, json={"request": QUESTION}, headers=claims(workspace=WORKSPACE)).status_code == 401
        assert client.post(PREFIX, json={"request": QUESTION}, headers=auth("approver")).status_code == 403
        preview = draft(client)
        path = f"{PREFIX}/{preview['draft_number']}"
        assert client.get(path, headers=auth("approver")).status_code == 404
        assert action(client, preview, "approve").status_code == 404
        forged = action(client, preview, "confirm", "employee-b", **{
            "X-KB-Principal": "employee-a", "X-KB-Role": "approver", "X-KB-Workspace": WORKSPACE,
        })
        assert forged.json() == {"detail": "Travel draft unavailable"}
        other = draft(client)
        assert action(client, {**preview, "digest": other["digest"]}, "confirm").status_code == 409
        assert action(client, preview, "confirm").json()["status"] == "confirmed"
        with write_transaction(database) as db:
            db.execute("UPDATE documents SET visibility='private', acl_scope='owner' WHERE id=?", (source,))
        assert action(client, preview, "approve", "approver").json() == {"detail": "Travel draft unavailable"}
        revoked = client.get(path, headers=auth("employee-a"))
        assert revoked.status_code == 404 and revoked.headers["Cache-Control"] == "no-store"
        row, entries, events = persisted(engine, preview)
        assert row["status"] == "confirmed" and not entries
        assert {(event["actor"], event["subject"], event["decision"], event["outcome"]) for event in events} >= {
            ("employee-a", "employee-a", "confirm", "confirmed"),
            ("employee-b", "employee-a", "confirm", "denied"),
            ("approver", "employee-a", "approve", "denied"),
        }
        metric("identity-revocation", started, tickets=0)


@evaluated("timeout-restart")
def test_unknown_delivery_recovers_after_restart(demo, database, monkeypatch):
    connect, engine = demo
    trace = database.with_name("agent-trace.sqlite3")
    module = (Path(__file__).resolve().parents[2] / "agent-trace.mjs").as_uri()
    subprocess.run(["node", "--input-type=module", "-e",
                    f"import {{openTraceStore}} from '{module}'; openTraceStore(process.argv[1]).close();",
                    str(trace)], check=True)
    original = Sandbox.deliver

    def lose_response(sandbox, row):
        original(sandbox, row)
        raise TimeoutError

    def unreachable(*_):
        raise TimeoutError

    with connect() as client:
        seed(client)
        started = perf_counter()
        preview = draft(client)
        assert preview["citations"][0]["ordinal"] == 3
        assert action(client, preview, "confirm").status_code == 200
        with monkeypatch.context() as fault:
            fault.setattr(Sandbox, "deliver", lose_response)
            assert action(client, preview, "approve", "approver").json()["status"] == "pending"
        row, entries, _ = persisted(engine, preview)
        assert row["status"] == "pending" and len(entries) == 1
        original_number = entries[0]["number"]
        with monkeypatch.context() as fault:
            fault.setattr(Sandbox, "lookup", unreachable)
            path = f"{PREFIX}/{preview['draft_number']}"
            assert client.get(path, headers=auth("employee-a")).json()["status"] == "pending"
    with connect() as restarted:
        assert restarted.get(path, headers=auth("employee-a")).json()["ticket_number"] == original_number
        assert action(restarted, preview, "confirm").json()["ticket_number"] == original_number
        assert restarted.get(f"{PREFIX}/arbitrary-sensitive-string", headers=auth("employee-a")).status_code == 404
    row, entries, events = persisted(engine, preview)
    assert row["status"] == "delivered" and len(entries) == 1
    recovery = next(event for event in events if event["outcome"] == "recovered")
    with closing(sqlite3.connect(trace)) as db:
        assert "arbitrary-sensitive-string" not in str(db.execute("SELECT detail FROM event").fetchall())
        diagnostics = db.execute(
            "SELECT trace_id,detail,body_status FROM event WHERE stage='travel.ticket' AND status='recovered'"
        ).fetchall()
    assert len(diagnostics) == 1
    trace_id, details, body_status = diagnostics[0]
    assert trace_id == recovery["request_id"]
    assert json.loads(details)["draft_number"] == recovery["draft_number"]
    assert body_status == "not_captured"
    assert QUESTION not in str(events) + details
    metric("timeout-restart", started, citation_ordinals=[3], citations_checked=True, tickets=1)


@evaluated("pending-read-only")
def test_precommit_timeout_get_is_read_only(demo, monkeypatch):
    connect, engine = demo
    monkeypatch.setattr("myproject_kb.api.run_engine", lambda: sa.create_engine(
        engine.url, pool_size=1, max_overflow=0, pool_timeout=0.5,
    ))

    def timeout(*_):
        raise TimeoutError

    with connect() as client:
        seed(client)
        started = perf_counter()
        preview = draft(client)
        assert action(client, preview, "confirm").status_code == 200
        with monkeypatch.context() as fault:
            fault.setattr(Sandbox, "deliver", timeout)
            assert action(client, preview, "approve", "approver").json()["status"] == "pending"
        path = f"{PREFIX}/{preview['draft_number']}"
        assert client.get(path, headers=auth("employee-a")).json()["status"] == "pending"
        assert not persisted(engine, preview)[1]
        result = action(client, preview, "confirm").json()
        assert result["status"] == "delivered"
        assert [row["number"] for row in persisted(engine, preview)[1]] == [result["ticket_number"]]
    metric("pending-read-only", started, tickets=1)


@evaluated("pre-execution-revocation")
def test_revocation_between_approval_and_delivery(demo, database, monkeypatch):
    connect, engine = demo
    original = Sandbox.lookup
    with connect() as client:
        source = seed(client)
        started = perf_counter()
        preview = draft(client)
        assert action(client, preview, "confirm").status_code == 200

        def revoke(sandbox, key):
            with write_transaction(database) as db:
                db.execute("UPDATE documents SET visibility='private', acl_scope='owner' WHERE id=?", (source,))
            return original(sandbox, key)

        monkeypatch.setattr(Sandbox, "lookup", revoke)
        assert action(client, preview, "approve", "approver").json() == {"detail": "Travel draft unavailable"}
        row, entries, events = persisted(engine, preview)
        assert row["status"] == "pending" and not entries
        assert events[-1]["decision"] == "reconcile" and events[-1]["outcome"] == "denied"
    metric("pre-execution-revocation", started, tickets=0)


@evaluated("approver-access-revoked")
def test_employee_retry_revalidates_approver_evidence(demo, database, monkeypatch):
    connect, engine = demo

    def timeout(*_):
        raise TimeoutError

    with connect() as client:
        source = seed(client)
        started = perf_counter()
        preview = draft(client)
        assert action(client, preview, "confirm").status_code == 200
        with monkeypatch.context() as fault:
            fault.setattr(Sandbox, "deliver", timeout)
            assert action(client, preview, "approve", "approver").json()["status"] == "pending"
        with write_transaction(database) as db:
            db.execute("UPDATE documents SET visibility='private', acl_scope='owner', owner='employee-a' WHERE id=?", (source,))
        path = f"{PREFIX}/{preview['draft_number']}"
        assert client.get(path, headers=auth("employee-a")).json()["status"] == "pending"
        assert action(client, preview, "confirm").json() == {"detail": "Travel draft unavailable"}
        assert not persisted(engine, preview)[1]
    metric("approver-access-revoked", started, tickets=0)


@evaluated("standalone-rule-and-conflict")
def test_standalone_rule_and_same_document_conflict(demo):
    connect, _ = demo
    with connect() as client:
        rule = "车票遗失的，须提供书面说明。"
        source = seed(client, rule, "receipt-only.md")
        started = perf_counter()
        preview = draft(client)
        assert [(item["document_id"], item["ordinal"]) for item in preview["citations"]] == [(source, 1)]
        assert rule in preview["checklist"][0]
        assert client.delete(f"/v1/documents/{source}", headers=claims(workspace=WORKSPACE)).status_code == 204
        seed(client, rule + "车票遗失的，须出具单位证明。", "conflict.md")
        assert draft(client) == {"status": "insufficient_evidence"}
    metric("standalone-rule-and-conflict", started, citation_ordinals=[1], citations_checked=True)
