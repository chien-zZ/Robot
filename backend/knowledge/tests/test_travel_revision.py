from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from uuid import uuid4

import pytest
from test_service import claims, upload
from test_travel_worker import TASK, WORKSPACE, confirm_call, enable_metered_review, seed, send, worker

from myproject_kb import travel_revision
from myproject_kb.db import connect
from myproject_kb.travel_worker import TravelWorker

BOARDING_POLICY = "登机牌遗失的，须提供航空公司出具的乘机证明。"


def revise_call(confirm, **fields):
    return {**confirm, "tool": "revise_draft", "eventId": str(uuid4()), "receiptType": "boarding_pass", **fields}


def attempts(database):
    with connect(database, readonly=True) as db:
        return db.execute("SELECT * FROM travel_task_attempts WHERE task_id=%s ORDER BY kind,attempt_id", (TASK,)).fetchall()


def charge_planner(database, per_step):
    with connect(database) as db:
        db.execute("""
            INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,
                kind,step_id,operation_key,reserved_at,reserved_ms,settled_at,settled_ms)
            SELECT %s,gen_random_uuid(),1,0,gen_random_uuid(),'tool',step,md5(step),now(),%s,now(),%s
            FROM unnest(ARRAY['classify','evidence','draft']) AS steps(step)
        """, (TASK, per_step, per_step))


@pytest.mark.parametrize("withdraw_first", [False, True])
def test_revision_preserves_charges_and_requires_reconfirmation(worker, confirm_call, client, database, withdraw_first):
    seed(client, BOARDING_POLICY, "boarding.md")
    enable_metered_review(database)
    charge_planner(database, 48000)
    original = attempts(database)
    if withdraw_first:
        confirmed = send(worker, confirm_call)
        blocked = revise_call(confirm_call, expectedCheckpointVersion=confirmed["checkpoint_version"])
        assert send(worker, blocked, 409) == "TRAVEL_REVIEW_STATE_CONFLICT"
        send(worker, dict(confirm_call, tool="withdraw_draft", eventId=str(uuid4()),
                          expectedCheckpointVersion=confirmed["checkpoint_version"]))
    editable = send(worker, {"tool": "review_draft"})
    call = revise_call(confirm_call, expectedCheckpointVersion=editable["checkpoint_version"])
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: send(worker, call, (200, 409)), range(2)))
    revised = send(TravelWorker(worker.workflow, worker.signing_key), call)
    assert all(result == revised or result == "TRAVEL_REVISION_PENDING" for result in results)
    assert revised["draft_number"] == editable["draft_number"] and revised["digest"] != editable["digest"]
    assert (revised["draft_version"], revised["checkpoint_version"], revised["status"], revised["receipt_type"]) == (
        2, editable["checkpoint_version"] + 1, "draft", "boarding_pass",
    )
    assert "乘机证明" in "".join(revised["checklist"])
    assert [item["filename"] for item in revised["citations"]] == ["boarding.md"]
    correction, *planner = attempts(database)
    assert planner == original and correction["kind"] == "revision"
    assert 0 <= correction["settled_ms"] <= correction["reserved_ms"] == 6000
    assert send(worker, dict(call, receiptType="fare_ticket"), 409) == "TRAVEL_REVIEW_EVENT_CONFLICT"
    fresh = dict(confirm_call, eventId=str(uuid4()), expectedCheckpointVersion=revised["checkpoint_version"])
    assert send(worker, fresh, 409) == "TRAVEL_REVIEW_STALE"
    assert send(worker, dict(fresh, digest=revised["digest"], draftVersion=2))["status"] == "confirmed"


def test_private_policy_cannot_ground_correction(worker, confirm_call, client, database):
    enable_metered_review(database)
    policy = upload(client, "private.md", BOARDING_POLICY.encode(), headers=claims(WORKSPACE), visibility="private")
    assert policy.status_code == 200
    original = send(worker, {"tool": "review_draft"})
    call = revise_call(confirm_call)
    for _ in range(2):
        assert send(worker, call, 409) == "TRAVEL_REVISION_EVIDENCE"
    assert send(worker, {"tool": "review_draft"}) == original
    assert send(worker, revise_call(confirm_call), 409) == "TRAVEL_REVISION_BUDGET"
    charge, = attempts(database)
    assert charge["settled_ms"] is not None


def test_exhausted_active_budget_never_admits_revision(worker, confirm_call, client, database):
    enable_metered_review(database)
    charge_planner(database, 50000)
    seed(client, BOARDING_POLICY, "boarding.md")
    original = attempts(database)
    assert send(worker, revise_call(confirm_call), 409) == "TRAVEL_REVISION_BUDGET"
    assert attempts(database) == original


def test_confirmation_winning_after_reservation_fences_revision(worker, confirm_call, client, database, monkeypatch):
    enable_metered_review(database)
    seed(client, BOARDING_POLICY, "boarding.md")
    transaction = travel_revision.write_transaction
    confirmed = []

    @contextmanager
    def confirm_between_reservation_and_revision(database):
        with transaction(database) as db:
            yield db
        if not confirmed:
            confirmed.append(send(worker, confirm_call))

    monkeypatch.setattr(travel_revision, "write_transaction", confirm_between_reservation_and_revision)
    call = revise_call(confirm_call)
    assert send(worker, call, 409) == "TRAVEL_REVIEW_STALE"
    assert send(worker, call, 409) == "TRAVEL_REVIEW_STALE"
    assert send(worker, {"tool": "review_draft"}) == confirmed[0]
    assert confirmed[0]["digest"] == confirm_call["digest"]
    charge, = attempts(database)
    assert charge["settled_ms"] is not None


def test_revision_interruption_preserves_draft_and_pending_charge(worker, confirm_call, client, database, monkeypatch):
    enable_metered_review(database)
    seed(client, BOARDING_POLICY, "boarding.md")
    original = send(worker, {"tool": "review_draft"})
    apply = travel_revision.apply_revision

    def interrupt_after_write(*args):
        apply(*args)
        raise TimeoutError("Synthetic interruption before commit")

    call = revise_call(confirm_call)
    with monkeypatch.context() as scoped:
        scoped.setattr(travel_revision, "apply_revision", interrupt_after_write)
        assert send(worker, call, 503) == "TRAVEL_UNAVAILABLE"
    restarted = TravelWorker(worker.workflow, worker.signing_key)
    assert send(restarted, call, 409) == "TRAVEL_REVISION_PENDING"
    assert send(restarted, revise_call(confirm_call), 409) == "TRAVEL_REVISION_BUDGET"
    assert send(restarted, {"tool": "review_draft"}) == original
    charge, = attempts(database)
    assert charge["reserved_ms"] == 12000 and charge["settled_ms"] is None
