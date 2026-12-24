from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from test_travel_worker import ACCOUNT, APPROVER, HEADER, confirm_call, enable_metered_review, send, worker

from myproject_kb import travel_approval
from myproject_kb.db import connect, write_transaction
from myproject_kb.travel_worker import TravelWorker


def approver_call(worker, call, expected=200, account=APPROVER):
    return send(worker, call, expected, dict(HEADER, account_id=account, request_id=None))


def inbox(worker, account=APPROVER):
    return approver_call(worker, {"tool": "approval_inbox", "limit": 20, "cursor": None}, account=account)["items"]


@pytest.fixture
def approval(worker, confirm_call, database):
    enable_metered_review(database)
    assert inbox(worker) == []
    preview = send(worker, confirm_call)
    return dict(confirm_call, tool="approve_draft", eventId=str(uuid4()), draftNumber=preview["draft_number"],
                expectedCheckpointVersion=preview["checkpoint_version"])


def tickets(database):
    with connect(database, readonly=True) as db:
        return db.execute("SELECT number,subject,digest FROM travel_sandbox_tickets").fetchall()


def test_assigned_approver_gets_exact_grounded_detail_and_one_ticket(worker, approval, database):
    detail = {"tool": "approval_detail", "draftNumber": approval["draftNumber"]}
    assert [item["draft_number"] for item in inbox(worker)] == [approval["draftNumber"]]
    for account in (ACCOUNT, str(uuid4())):
        assert inbox(worker, account) == []
        assert approver_call(worker, detail, 404, account) == "TRAVEL_DRAFT_NOT_FOUND"
        assert approver_call(worker, approval, 404, account) == "TRAVEL_DRAFT_NOT_FOUND"
    review = approver_call(worker, detail)
    assert review["digest"] == approval["digest"] and review["citations"] and review["checklist"]
    assert approver_call(worker, dict(approval, draftVersion=2), 409) == "TRAVEL_REVIEW_STALE"
    assert approver_call(worker, dict(approval, digest="0" * 64), 409) == "TRAVEL_REVIEW_STALE"
    result = approver_call(worker, approval)
    assert result["status"] == "delivered" and result["checkpoint_version"] == review["checkpoint_version"] + 1
    assert result["draft_version"] == review["draft_version"] and result["read_only"]
    assert inbox(worker) == [] and approver_call(worker, detail) == result
    restarted = TravelWorker(worker.workflow, worker.signing_key)
    assert approver_call(restarted, approval) == result
    assert approver_call(restarted, dict(approval, eventId=str(uuid4())), 409) == "TRAVEL_REVIEW_STALE"
    assert tickets(database) == [{"number": result["ticket_number"], "subject": ACCOUNT, "digest": approval["digest"]}]
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT count(*) AS n FROM travel_review_events").fetchone()["n"] == 2
        assert not db.execute("SELECT 1 FROM travel_task_attempts").fetchall()


def test_approval_and_withdrawal_have_one_winner(worker, approval, confirm_call, database):
    withdrawal = dict(confirm_call, tool="withdraw_draft", eventId=str(uuid4()),
                      expectedCheckpointVersion=approval["expectedCheckpointVersion"])
    with ThreadPoolExecutor(max_workers=2) as pool:
        approved = pool.submit(approver_call, worker, approval, (200, 409))
        withdrawn = pool.submit(send, worker, withdrawal, (200, 409))
        results = (approved.result(), withdrawn.result())
    assert results.count("TRAVEL_REVIEW_STALE") == 1
    winner = next(result for result in results if isinstance(result, dict))
    assert winner["checkpoint_version"] == approval["expectedCheckpointVersion"] + 1
    assert len(tickets(database)) == int(winner["status"] == "delivered")
    assert inbox(worker) == []


def test_old_approval_is_stale_after_withdrawal_and_reconfirmation(worker, approval, confirm_call, database):
    withdrawn = send(worker, dict(confirm_call, tool="withdraw_draft", eventId=str(uuid4()),
                                  expectedCheckpointVersion=approval["expectedCheckpointVersion"]))
    assert inbox(worker) == []
    assert approver_call(worker, approval, 409) == "TRAVEL_REVIEW_STALE"
    confirmed = send(worker, dict(confirm_call, eventId=str(uuid4()), expectedCheckpointVersion=withdrawn["checkpoint_version"]))
    assert confirmed["digest"] == approval["digest"]
    assert approver_call(worker, approval, 409) == "TRAVEL_REVIEW_STALE"
    assert tickets(database) == []
    accepted = dict(approval, eventId=str(uuid4()), expectedCheckpointVersion=confirmed["checkpoint_version"])
    assert approver_call(worker, accepted)["status"] == "delivered"


def test_approver_cannot_use_evidence_visible_only_to_employee(worker, approval, database):
    with write_transaction(database) as db:
        db.execute("UPDATE documents SET owner=%s,visibility='private',acl_scope=%s", (ACCOUNT, ACCOUNT))
    assert send(worker, {"tool": "review_draft"})["citations"]
    assert inbox(worker) == []
    assert approver_call(worker, {"tool": "approval_detail", "draftNumber": approval["draftNumber"]}, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    assert approver_call(worker, approval, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    assert tickets(database) == []


@pytest.mark.parametrize("committed", [False, True])
def test_unknown_sandbox_result_freezes_writes_across_worker_restart(worker, approval, confirm_call, database, monkeypatch, committed):
    deliver = worker.workflow.sandbox.deliver
    calls = []

    def lose_response(row):
        calls.append(row["operation_key"])
        if committed:
            deliver(row)
        raise TimeoutError("Synthetic sandbox timeout")

    monkeypatch.setattr(worker.workflow.sandbox, "deliver", lose_response)
    pending = approver_call(worker, approval)
    assert pending["status"] == "pending" and pending["ticket_number"] is None and pending["read_only"]
    assert pending["checkpoint_version"] == approval["expectedCheckpointVersion"] + 1
    restarted = TravelWorker(worker.workflow, worker.signing_key)
    assert approver_call(restarted, approval) == pending
    assert approver_call(restarted, dict(approval, eventId=str(uuid4())), 409) == "TRAVEL_REVIEW_STALE"
    assert send(worker, dict(confirm_call, tool="withdraw_draft", eventId=str(uuid4()),
                             expectedCheckpointVersion=pending["checkpoint_version"]), 409) == "TRAVEL_REVIEW_READ_ONLY"
    assert len(calls) == 1 and len(tickets(database)) == int(committed)


def test_grant_revoked_after_claim_blocks_sandbox_write(worker, approval, database, monkeypatch):
    deliver = travel_approval.deliver_approved_draft

    def revoke_then_deliver(*args):
        with connect(database) as db:
            db.execute("DELETE FROM console_travel_bindings WHERE employee_id=%s", (ACCOUNT,))
        return deliver(*args)

    monkeypatch.setattr(travel_approval, "deliver_approved_draft", revoke_then_deliver)
    assert approver_call(worker, approval, 404) == "TRAVEL_DRAFT_NOT_FOUND"
    assert tickets(database) == [] and inbox(worker) == []
