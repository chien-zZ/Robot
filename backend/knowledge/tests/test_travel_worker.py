"""Private frames against the isolated managed PostgreSQL schema."""

import asyncio
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from io import BytesIO
from secrets import token_bytes
from uuid import uuid4

import psycopg
import pytest
from test_service import claims, upload
from test_travel_ticket import persisted, seed as seed_policy

from myproject_kb import policy_answers, travel_review, travel_worker
from myproject_kb.db import connect, write_transaction
from myproject_kb.internal_request import SIZES, handle
from myproject_kb.runs_store import run_engine
from myproject_kb.travel_ticket import TravelWorkflow
from myproject_kb.travel_worker import TravelWorker

QUESTION = "住宿费的发票遗失了，只有复印件，请准备报销补办草稿。"
LINKED_POLICY = "住宿费发票遗失的，须提供书面情况说明和发票复印件，发票复印件要求见《住宿补办细则》。"
REQUIREMENT = "发票复印件须由原酒店加盖发票专用章。"
SUPPLEMENT = "住宿补办细则.md"
ACCOUNT, APPROVER, REQUEST = (str(uuid4()) for _ in range(3))
TASK = f"{ACCOUNT}:{REQUEST}"
HEADER = {"id": 7, "travel": True, "account_id": ACCOUNT, "request_id": REQUEST}
ATTEMPTS = {step: uuid4() for step in ("classify", "evidence", "draft")}
WORKSPACE = "travel-web"
seed = partial(seed_policy, workspace=WORKSPACE)


@pytest.fixture
def worker(database):
    with connect(database) as db:
        db.execute("""
            INSERT INTO console_accounts(id,email,password_hash)
            VALUES (%s,'test@example.invalid','unused'), (%s,'approver@example.invalid','unused')
        """, (ACCOUNT, APPROVER))
        db.execute("INSERT INTO console_travel_bindings(employee_id,approver_id) VALUES (%s,%s)", (ACCOUNT, APPROVER))
        db.execute("INSERT INTO web_threads(account_id,id) VALUES (%s,'thread')", (ACCOUNT,))
        db.execute("""
            INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at)
            VALUES (%s,%s,'thread',%s,'travel_draft','running','now','now')
        """, (ACCOUNT, REQUEST, QUESTION))
        db.execute("""
            INSERT INTO travel_tasks(id,account_id,request_id,plan_version,workspace,grant_id,proposal_attempt_id,budget)
            SELECT %s,employee_id,%s,1,workspace,grant_id,gen_random_uuid(),'{}' FROM console_travel_bindings
        """, (TASK, REQUEST))
    engine = run_engine(database)
    try:
        yield TravelWorker(TravelWorkflow(database, engine), token_bytes(32))
    finally:
        engine.dispose()


def proposal(step, tool, **inputs):
    key = hashlib.sha256(f'["travel","{TASK}","{step}"]'.encode()).hexdigest()[:32]
    return {
        "task_id": TASK, "plan_version": 1, "attempt_id": str(ATTEMPTS[step]), "step_id": step,
        "tool": tool, "operation_key": key, "inputs": inputs,
    }


def reserve(worker, call):
    step = call["step_id"]
    with connect(worker.workflow.database) as db:
        inserted = db.execute("""
            INSERT INTO travel_task_steps(task_id,step_id,attempt_id,operation_key) VALUES (%s,%s,%s,%s)
            ON CONFLICT (task_id,step_id) DO NOTHING
        """, (TASK, step, ATTEMPTS[step], call["operation_key"]))
        if inserted.rowcount:
            db.execute("UPDATE travel_tasks SET status=%s, checkpoint_version=checkpoint_version+1 WHERE id=%s",
                       ("waiting_reconciliation" if step == "draft" else "running", TASK))
        version = db.execute("SELECT checkpoint_version FROM travel_tasks WHERE id=%s", (TASK,)).fetchone()["checkpoint_version"]
    return dict(call, checkpoint_version=version)


def send(worker, call, expected=200, header=HEADER):
    if "step_id" in call and "checkpoint_version" not in call:
        call = reserve(worker, call) if worker else dict(call, checkpoint_version=1)
    pipe = BytesIO()
    asyncio.run(handle(None, pipe, None, (header, json.dumps(call).encode()), travel=worker))
    pipe.seek(0)
    size, length = SIZES.unpack(pipe.read(SIZES.size))
    meta = json.loads(pipe.read(size))
    if isinstance(expected, tuple):
        assert meta["status"] in expected
        expected = meta["status"]
    assert meta["id"] == header["id"] and meta["status"] == expected
    result = json.loads(pipe.read(length))
    assert result["ok"] is (expected == 200)
    if expected == 200:
        assert result["tool"] == call["tool"] and result["error"] is None
        return result["data"]
    assert result["data"] is None
    return result["error"]["code"]


def resolve(worker, question=QUESTION):
    classification = send(worker, proposal("classify", "classify_receipt", question=question))
    assert classification == {"status": "classified", "receipt": "住宿发票遗失"}
    return send(worker, proposal("evidence", "resolve_policy", question=question, classify=classification))


def test_metered_worker_requires_a_current_attempt(worker, database):
    call = reserve(worker, proposal("classify", "classify_receipt", question=QUESTION))
    with connect(database) as db:
        db.execute("""
            UPDATE travel_tasks SET budget_model_limit=6, budget_tool_limit=3, budget_active_limit_ms=150000,
                execution_owner=gen_random_uuid(), execution_expires_at=clock_timestamp()+interval '1 minute'
            WHERE id=%s
        """, (TASK,))
    assert send(worker, call, 403) == "TRAVEL_DENIED"
    with connect(database) as db:
        db.execute("""
            INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,
                kind,step_id,operation_key,reserved_at,reserved_ms)
            SELECT id,%s,plan_version,checkpoint_version-1,execution_owner,'tool','classify',%s,
                clock_timestamp()-interval '1 minute',50000 FROM travel_tasks WHERE id=%s
        """, (call["attempt_id"], call["operation_key"], TASK))
    assert send(worker, call, 403) == "TRAVEL_DENIED"
    with connect(database) as db:
        assert db.execute("SELECT result FROM travel_task_steps").fetchone()["result"] is None
        db.execute("UPDATE travel_task_attempts SET reserved_at=clock_timestamp() WHERE task_id=%s", (TASK,))
    assert send(worker, call) == {"status": "classified", "receipt": "住宿发票遗失"}


@pytest.mark.parametrize("linked", [False, True])
def test_private_draft_single_retrieval_and_replay(worker, client, monkeypatch, linked):
    if linked:
        ids = [seed(client, LINKED_POLICY), seed(client, REQUIREMENT, SUPPLEMENT)]
    else:
        ids = [seed(client)]
    reads = []

    def read_candidates(*args, **kwargs):
        reads.append(True)
        return connect(*args, **kwargs)

    monkeypatch.setattr(policy_answers, "connect", read_candidates)
    evidence = resolve(worker)
    assert evidence["status"] == "grounded"
    assert list(dict.fromkeys(source["document_id"] for source in evidence["citations"])) == ids
    assert "原酒店加盖发票专用章" in "".join(evidence["checklist"])
    if linked:
        assert evidence["checklist"][-1] == f"{REQUIREMENT} [2]"
    other = TravelWorker(worker.workflow, worker.signing_key)
    call = reserve(worker, proposal("draft", "create_draft", evidence=evidence))
    assert send(worker, dict(call, checkpoint_version=call["checkpoint_version"] - 1), 403) == "WRITE_NOT_APPLIED"
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(send, other, call, (200, 403))
        replay = pool.submit(send, worker, call, (200, 403))
        outcomes = [first.result(), replay.result()]
    outcomes.remove("WRITE_NOT_APPLIED")
    preview, = outcomes
    assert preview["status"] == "draft" and preview["ticket_number"] is None
    assert preview["citations"] == evidence["citations"] and preview["checklist"] == evidence["checklist"]
    row, tickets, audit = persisted(worker.workflow.engine, preview)
    assert row["operation_key"] == call["operation_key"] and row["subject"] == ACCOUNT and row["workspace"] == WORKSPACE
    assert len(reads) == 1
    assert not tickets and [event["outcome"] for event in audit] == ["draft"]


@pytest.mark.parametrize("case", [
    "missing", "unrelated", "foreign", "private", "scope", "second_link", "conflicting_detail", "conflicting_rule",
])
def test_linked_policy_requires_unique_readable_support(worker, client, database, case):
    question = QUESTION
    if case == "scope":
        question = "按我们公司制度，" + QUESTION
        with connect(database) as db:
            db.execute("UPDATE web_requests SET question=%s", (question,))
        seed(client, f"# 本公司差旅制度\n{LINKED_POLICY}")
        seed(client, REQUIREMENT, SUPPLEMENT)
    else:
        seed(client, LINKED_POLICY)
    if case == "unrelated":
        seed(client, REQUIREMENT, "其他细则.md")
    if case == "foreign":
        seed(client, REQUIREMENT, SUPPLEMENT, workspace="another-workspace")
    if case == "private":
        hidden = upload(client, SUPPLEMENT, REQUIREMENT.encode(), headers=claims(WORKSPACE), visibility="private")
        assert hidden.status_code == 200
    if case == "second_link":
        seed(client, "发票复印件须按《盖章细则》办理。", SUPPLEMENT)
        seed(client, REQUIREMENT, "盖章细则.md")
    if case == "conflicting_detail":
        seed(client, f"{REQUIREMENT}\n发票复印件须由财务部门盖章。", SUPPLEMENT)
    if case == "conflicting_rule":
        seed(client, REQUIREMENT, SUPPLEMENT)
        seed(client, "住宿费发票遗失的，不予报销。", "另一份报销制度.md")
    assert resolve(worker, question) == {"status": "insufficient_evidence"}
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()
        assert not db.execute("SELECT 1 FROM travel_sandbox_tickets").fetchone()


@pytest.mark.parametrize("change", ["private", "replace", "text", "forged"])
def test_dependent_reference_is_checked_under_the_write_guard(worker, client, database, change):
    seed(client, LINKED_POLICY)
    supplement = seed(client, REQUIREMENT, SUPPLEMENT)
    evidence = resolve(worker)
    assert evidence["citations"][1]["document_id"] == supplement
    if change == "replace":
        revised = client.put(f"/v1/documents/{supplement}", params={"filename": SUPPLEMENT},
                             headers=claims(WORKSPACE), content="发票复印件须由财务部门盖章。".encode())
        assert revised.status_code == 200 and revised.json()["id"] != supplement
    elif change == "forged":
        evidence["citations"].pop()
    else:
        with write_transaction(database) as db:
            db.execute({
                "private": "UPDATE documents SET visibility='private', acl_scope=owner WHERE id=%s",
                "text": "UPDATE chunks SET text='已替换' WHERE document_id=%s",
            }[change], (supplement,))
    call = proposal("draft", "create_draft", evidence=evidence)
    if change == "forged":
        assert send(worker, call, 403) == "WRITE_NOT_APPLIED"
    else:
        assert send(worker, call) == {"status": "insufficient_evidence"}
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()
        assert not db.execute("SELECT 1 FROM travel_sandbox_tickets").fetchone()


def test_unbound_public_and_forged_requests_cannot_draft(worker, client, database):
    seed(client)
    classify = proposal("classify", "classify_receipt", question=QUESTION)
    assert send(None, classify, 403) == "TRAVEL_DENIED"
    assert client.post("/v1/travel-worker", headers=claims(), json=classify).status_code == 404
    send(worker, classify, 403, dict(HEADER, account_id=str(uuid4())))
    send(worker, classify, 403, dict(HEADER, employee="employee-a"))
    send(worker, proposal("classify", "classify_receipt", question="其他请求"), 403)
    send(worker, dict(classify, tool="approve"), 403)
    evidence = resolve(worker)
    call = proposal("draft", "create_draft", evidence=evidence)
    send(TravelWorker(worker.workflow, token_bytes(32)), call, 403)
    send(worker, dict(call, operation_key=uuid4().hex), 403)
    forged = dict(evidence, checklist=["伪造规则 [1]"])
    assert send(worker, proposal("draft", "create_draft", evidence=forged), 403) == "WRITE_NOT_APPLIED"
    with write_transaction(database) as db:
        db.execute("DELETE FROM console_travel_bindings WHERE employee_id=%s", (ACCOUNT,))
    assert send(worker, call, 403) == "WRITE_NOT_APPLIED"
    with write_transaction(database) as db:
        db.execute("INSERT INTO console_travel_bindings(employee_id,approver_id) VALUES (%s,%s)", (ACCOUNT, APPROVER))
    assert send(worker, call, 403) == "WRITE_NOT_APPLIED"
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()


@pytest.mark.parametrize("change", ["mode", "version", "question", "disabled", "approver", "private", "text"])
def test_final_authorization_and_evidence_checks(worker, client, database, change):
    seed(client)
    call = proposal("draft", "create_draft", evidence=resolve(worker))
    with write_transaction(database) as db:
        db.execute({
            "mode": "UPDATE web_requests SET mode='knowledge'",
            "version": "UPDATE web_requests SET attempt=2",
            "question": "UPDATE web_requests SET question='另一趟出差的住宿发票遗失了'",
            "disabled": "UPDATE console_accounts SET status='disabled' WHERE email='test@example.invalid'",
            "approver": "UPDATE console_accounts SET status='disabled' WHERE email='approver@example.invalid'",
            "private": "UPDATE documents SET visibility='private', acl_scope='owner'",
            "text": "UPDATE chunks SET text='已替换'",
        }[change])
    if change in ("private", "text"):
        assert send(worker, call) == {"status": "insufficient_evidence"}
    else:
        assert send(worker, call, 403) == "WRITE_NOT_APPLIED"
    if change == "version":
        assert send(worker, dict(call, plan_version=2), 403) == "WRITE_NOT_APPLIED"
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()


@pytest.mark.parametrize("failure", [TimeoutError, ValueError])
def test_draft_and_checkpoint_roll_back_together(worker, client, database, monkeypatch, failure):
    seed(client)
    call = proposal("draft", "create_draft", evidence=resolve(worker))
    complete = travel_worker.complete_checkpoint
    attempts = []

    def fail_before_commit(db, call, result):
        complete(db, call, result)
        attempts.append(result)
        raise failure

    monkeypatch.setattr(travel_worker, "complete_checkpoint", fail_before_commit)
    assert send(worker, call, 503) == "UNKNOWN_WRITE"
    assert len(attempts) == 1
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()
        assert not db.execute("SELECT 1 FROM travel_task_drafts").fetchone()
        assert db.execute("SELECT status FROM travel_tasks").fetchone()["status"] == "waiting_reconciliation"
        assert db.execute("SELECT result FROM travel_task_steps WHERE step_id='draft'").fetchone()["result"] is None


@pytest.mark.parametrize("ambiguous", [False, True])
def test_no_policy_and_ambiguous_input_do_not_write(worker, database, ambiguous):
    if ambiguous:
        with connect(database) as db:
            db.execute("UPDATE web_requests SET question='差旅票据遗失了'")
        result = send(worker, proposal("classify", "classify_receipt", question="差旅票据遗失了"))
        assert result == {"status": "clarification_required"}
    else:
        assert resolve(worker) == {"status": "insufficient_evidence"}
    with connect(database) as db:
        assert not db.execute("SELECT 1 FROM travel_drafts").fetchone()


def test_employee_review_rechecks_the_original_grant_and_exact_draft(worker, client, database):
    review = {"tool": "review_draft"}
    assert send(worker, review, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    seed(client)
    preview = send(worker, proposal("draft", "create_draft", evidence=resolve(worker)))
    with connect(database) as db:
        version = db.execute("SELECT checkpoint_version FROM travel_tasks").fetchone()["checkpoint_version"]
    expected = {**preview, "receipt_type": "hotel_invoice", "draft_version": 1,
                "checkpoint_version": version, "read_only": True}
    before = persisted(worker.workflow.engine, preview)
    assert send(TravelWorker(worker.workflow, token_bytes(32)), review) == expected
    assert send(worker, review, 404, dict(HEADER, account_id=APPROVER)) == "TRAVEL_DRAFT_NOT_FOUND"
    assert send(worker, dict(review, account_id=APPROVER), 422) == "TRAVEL_DENIED"
    assert persisted(worker.workflow.engine, preview) == before
    with connect(database) as db:
        db.execute("UPDATE travel_task_drafts SET draft_version=2 WHERE task_id=%s", (TASK,))
    assert send(worker, review, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    with connect(database) as db:
        db.execute("UPDATE travel_task_drafts SET draft_version=1 WHERE task_id=%s", (TASK,))
        db.execute("DELETE FROM console_travel_bindings WHERE employee_id=%s", (ACCOUNT,))
    assert send(worker, review, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    with connect(database) as db:
        db.execute("INSERT INTO console_travel_bindings(employee_id,approver_id) VALUES (%s,%s)", (ACCOUNT, APPROVER))
    assert send(worker, review, 404) == "TRAVEL_DRAFT_NOT_FOUND"


@pytest.mark.parametrize("change", ["private", "text", "digest"])
def test_employee_review_hides_invalid_evidence_or_draft(worker, client, database, change):
    seed(client)
    send(worker, proposal("draft", "create_draft", evidence=resolve(worker)))
    with write_transaction(database) as db:
        db.execute({
            "private": "UPDATE documents SET visibility='private', acl_scope=owner",
            "text": "UPDATE chunks SET text='已替换'",
            "digest": "UPDATE travel_drafts SET digest=repeat('0',64)",
        }[change])
    assert send(worker, {"tool": "review_draft"}, 404) == "TRAVEL_DRAFT_NOT_FOUND"


def test_review_event_identity_is_unique_per_task(worker, database):
    event_id = uuid4()
    statement = """
        INSERT INTO travel_review_events(task_id,event_id,actor_id,action,expected_checkpoint_version,
            draft_version,draft_digest,payload_fingerprint)
        VALUES (%s,%s,%s,%s,6,1,repeat('a',64),%s)
    """
    with connect(database) as db:
        db.execute(statement, (TASK, event_id, ACCOUNT, "confirm", "b" * 64))
    with pytest.raises(psycopg.errors.UniqueViolation), connect(database) as db:
        db.execute(statement, (TASK, event_id, APPROVER, "approve", "c" * 64))
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT action, payload_fingerprint FROM travel_review_events").fetchall() == [
            {"action": "confirm", "payload_fingerprint": "b" * 64},
        ]


@pytest.fixture
def confirm_call(worker, client, database):
    seed(client)
    send(worker, proposal("draft", "create_draft", evidence=resolve(worker)))
    with connect(database) as db:
        db.execute("UPDATE web_requests SET status='completed' WHERE account_id=%s AND id=%s", (ACCOUNT, REQUEST))
    preview = send(worker, {"tool": "review_draft"})
    return {
        "tool": "confirm_draft", "eventId": str(uuid4()), "credentialVersion": 0,
        "draftVersion": preview["draft_version"], "digest": preview["digest"],
        "expectedCheckpointVersion": preview["checkpoint_version"],
    }


def enable_metered_review(database):
    with connect(database) as db:
        db.execute("""
            UPDATE travel_tasks SET budget_model_limit=6, budget_tool_limit=3, budget_active_limit_ms=150000 WHERE id=%s
        """, (TASK,))


def test_competing_confirmations_and_replay_across_worker_restart(worker, confirm_call, database):
    enable_metered_review(database)
    competitor = dict(confirm_call, eventId=str(uuid4()))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda call: send(worker, call, (200, 409)), (confirm_call, competitor)))
    winner, loser = sorted(zip(results, (confirm_call, competitor)), key=lambda pair: isinstance(pair[0], str))
    confirmed, accepted = winner
    assert loser[0] == "TRAVEL_REVIEW_STALE"
    new_worker = TravelWorker(worker.workflow, token_bytes(32))
    assert send(new_worker, accepted) == confirmed
    assert send(new_worker, dict(accepted, tool="withdraw_draft"), 409) == "TRAVEL_REVIEW_EVENT_CONFLICT"
    assert confirmed["checkpoint_version"] == confirm_call["expectedCheckpointVersion"] + 1
    assert confirmed["status"] == "confirmed" and confirmed["digest"] == confirm_call["digest"]
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT event_id::text AS id FROM travel_review_events").fetchall() == [{"id": accepted["eventId"]}]
        assert not db.execute("SELECT 1 FROM travel_sandbox_tickets").fetchall()
    with connect(database) as db:
        db.execute("DELETE FROM console_travel_bindings WHERE employee_id=%s", (ACCOUNT,))
    assert send(new_worker, accepted, 404) == "TRAVEL_DRAFT_NOT_FOUND"


@pytest.mark.parametrize("blocker", ["legacy", "unknown", "credential", "evidence", "grant"])
def test_confirmation_is_atomic_when_review_is_blocked(worker, confirm_call, database, blocker):
    if blocker != "legacy":
        enable_metered_review(database)
        with write_transaction(database) as db:
            db.execute({
                "unknown": "UPDATE travel_tasks SET status='waiting_reconciliation' WHERE id=%s",
                "credential": "UPDATE console_accounts SET credential_version=1 WHERE id=%s",
                "evidence": "UPDATE chunks SET text='已替换' WHERE document_id IN (SELECT id FROM documents WHERE workspace=%s)",
                "grant": "DELETE FROM console_travel_bindings WHERE employee_id=%s",
            }[blocker], ({"unknown": TASK, "credential": ACCOUNT, "evidence": WORKSPACE, "grant": ACCOUNT}[blocker],))
    expected = {"legacy": (409, "TRAVEL_REVIEW_READ_ONLY"), "unknown": (409, "TRAVEL_REVIEW_READ_ONLY"),
                "credential": (401, "TRAVEL_SESSION_EXPIRED"), "evidence": (404, "TRAVEL_DRAFT_NOT_FOUND"),
                "grant": (404, "TRAVEL_DRAFT_NOT_FOUND")}[blocker]
    assert send(worker, confirm_call, expected[0]) == expected[1]
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT status FROM travel_drafts").fetchone()["status"] == "draft"
        version = db.execute("SELECT checkpoint_version FROM travel_tasks").fetchone()["checkpoint_version"]
        assert version == confirm_call["expectedCheckpointVersion"]
        assert not db.execute("SELECT 1 FROM travel_review_events").fetchall()


def test_confirmation_rolls_back_draft_checkpoint_and_event_together(worker, confirm_call, database, monkeypatch):
    enable_metered_review(database)
    record_event = travel_review.record_review_event

    def fail_after_record(*args):
        record_event(*args)
        raise TimeoutError("Synthetic failure before commit")

    with monkeypatch.context() as scoped:
        scoped.setattr(travel_review, "record_review_event", fail_after_record)
        assert send(worker, confirm_call, 503) == "TRAVEL_UNAVAILABLE"
    preview = send(worker, {"tool": "review_draft"})
    assert (preview["status"], preview["checkpoint_version"]) == ("draft", confirm_call["expectedCheckpointVersion"])
    with connect(database, readonly=True) as db:
        assert not db.execute("SELECT 1 FROM travel_review_events").fetchall()
    assert send(worker, confirm_call)["status"] == "confirmed"
