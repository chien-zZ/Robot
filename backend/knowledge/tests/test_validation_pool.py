from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from statistics import median, stdev
from threading import Barrier, Event
from time import perf_counter

import psycopg
import pytest
from conftest import TOKEN
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from test_service import claims, upload

from myproject_kb import api, workflow
from myproject_kb.db import connect
from myproject_kb.runs_store import run_engine


QUESTION = "我们单位的跨组交接由谁复核？"
SOURCE = "本单位的跨组交接由轮值协调员复核。"
READER = claims(principal="bob", role="reader")
OWNER = claims(principal="alice", role="reader")


@pytest.fixture
def pooled_client(database, monkeypatch, request):
    pool_size = getattr(request, "param", None)
    if pool_size is None:
        engine = run_engine(database)
    else:
        engine = create_engine(
            "postgresql+psycopg://",
            creator=lambda: psycopg.connect(database, connect_timeout=3),
            hide_parameters=True, pool_pre_ping=True, pool_size=pool_size, max_overflow=0, pool_timeout=5,
        )
    monkeypatch.setattr(api, "run_engine", lambda _: engine)
    with TestClient(api.create_app(database, TOKEN)) as client:
        yield client, engine


def upload_source(client):
    response = upload(client, "handoff.md", SOURCE.encode())
    assert response.status_code == 200, response.text
    return response.json()["id"]


def ranked_reference(client, document_id, headers=READER):
    response = client.post("/v1/evidence/ranked", headers=headers, json={"question": QUESTION, "scope_question": QUESTION})
    assert response.status_code == 200, response.text
    [reference] = response.json()["references"]
    assert reference["document_id"] == document_id
    return reference


def validate(client, reference, headers=READER):
    return client.post("/v1/evidence/validate", headers=headers, json={"scope_question": QUESTION, "references": [reference]})


def assert_valid(client, reference, expected, headers=READER):
    assert_validation(validate(client, reference, headers), expected)


def assert_validation(response, expected):
    assert response.status_code == 200, response.text
    assert response.json() == {"valid": expected}


def validation_connection(db):
    current = db.execute("""
        SELECT pg_backend_pid() AS pid,
               current_setting('transaction_isolation') AS isolation,
               current_setting('transaction_read_only') AS readonly
    """).fetchone()
    assert (current["isolation"], current["readonly"]) == ("repeatable read", "on")
    return current["pid"]


def stop_validation_connection(database, pid):
    with connect(database) as db:
        stopped = db.execute("""
            SELECT pg_terminate_backend(pid, 5000) AS stopped FROM pg_stat_activity
            WHERE pid = %s AND datname = current_database()
        """, (pid,)).fetchone()
    assert stopped == {"stopped": True}


def test_validation_reuses_connection_with_fresh_snapshot_and_current_actor(pooled_client, database, monkeypatch):
    client, engine = pooled_client
    document_id = upload_source(client)
    original = ranked_reference(client, document_id)
    pids = []
    mutate_after_snapshot = False
    check_revision = workflow.check_revision

    def observe_snapshot(db):
        check_revision(db)
        pids.append(validation_connection(db))
        if mutate_after_snapshot:
            with connect(database) as writer:
                writer.execute("UPDATE chunks SET text = text || %s WHERE document_id = %s", ("已修订。", document_id))

    monkeypatch.setattr(workflow, "check_revision", observe_snapshot)
    assert_valid(client, original, True)
    mutate_after_snapshot = True
    assert_valid(client, original, True)
    mutate_after_snapshot = False
    assert_valid(client, original, False)
    current = ranked_reference(client, document_id)
    assert current["fingerprint"] != original["fingerprint"]
    assert_valid(client, current, True)

    with connect(database) as writer:
        writer.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (document_id,))
    assert_valid(client, current, False)
    assert_valid(client, current, True, OWNER)
    assert_valid(client, current, False, claims(workspace="other", principal="alice", role="reader"))
    assert_valid(client, current, False)
    assert len(pids) == 8 and len(set(pids)) == 1
    assert engine.pool.checkedout() == 0

    with engine.connect() as checkout:
        db = checkout.connection.driver_connection
        assert db.execute("SELECT pg_backend_pid(), current_setting('transaction_read_only'), "
                          "current_setting('transaction_isolation')").fetchone() == (pids[0], "off", "read committed")


def test_validation_fails_closed_and_recovers_from_bad_connections(pooled_client, database, monkeypatch):
    client, engine = pooled_client
    reference = ranked_reference(client, upload_source(client))
    pids = []
    fail = False
    check_revision = workflow.check_revision

    def observe_snapshot(db):
        check_revision(db)
        pids.append(validation_connection(db))
        if fail:
            db.execute("SELECT 1 / 0")

    monkeypatch.setattr(workflow, "check_revision", observe_snapshot)
    assert_valid(client, reference, True)
    fail = True
    response = validate(client, reference)
    assert response.status_code == 503
    assert response.json() == {"detail": "Knowledge base unavailable"}
    assert engine.pool.checkedout() == 0
    fail = False
    assert_valid(client, reference, True)
    assert pids[0] == pids[1] and pids[2] != pids[1]

    stop_validation_connection(database, pids[-1])
    assert_valid(client, reference, True)
    assert pids[3] != pids[2]
    assert engine.pool.checkedout() == 0


def concurrent_validations(pooled_client, monkeypatch, requests, samples, after_snapshots=None):
    client, engine = pooled_client
    snapshots = Barrier(len(requests) + 1, timeout=10)
    resume = Event()
    connections = Queue()
    check_revision = workflow.check_revision

    def observe_snapshot(db):
        check_revision(db)
        connections.put(validation_connection(db))
        snapshots.wait()
        assert resume.wait(timeout=10), "Validation snapshots were not released"

    def request_validation(reference, headers):
        started = perf_counter()
        response = validate(client, reference, headers)
        return response, (perf_counter() - started) * 1000

    with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=len(requests)) as executor:
        patch.setattr(workflow, "check_revision", observe_snapshot)
        futures = [executor.submit(request_validation, reference, headers) for reference, headers in requests]
        try:
            snapshots.wait()
            pids = tuple(connections.get_nowait() for _ in requests)
            peak = engine.pool.checkedout()
            assert len(set(pids)) == peak == engine.pool.size() == 2
            assert engine.pool.overflow() == 0
            if after_snapshots is not None:
                after_snapshots(pids)
        finally:
            resume.set()
        responses = []
        for future in futures:
            response, elapsed = future.result(timeout=15)
            responses.append(response)
            samples.append((elapsed, peak))
    assert engine.pool.checkedout() == 0
    return responses, set(pids)


@pytest.mark.parametrize("pooled_client", [2], indirect=True)
def test_validation_pool_overlaps_isolated_snapshots_and_recovers(pooled_client, database, monkeypatch):
    client, engine = pooled_client
    document_id = upload_source(client)
    original = ranked_reference(client, document_id)
    outsider = claims(workspace="other", principal="alice", role="reader")
    ungranted = claims(principal="carol", role="reader")
    samples = []

    def revise_and_revoke(_pids):
        with connect(database) as writer:
            changed = writer.execute("UPDATE chunks SET text = text || %s WHERE document_id = %s", ("已修订。", document_id))
            assert changed.rowcount == 1
            restricted = writer.execute("UPDATE documents SET visibility = 'private', acl_scope = owner WHERE id = %s", (document_id,))
            assert restricted.rowcount == 1

    def validate_pair(first, second, after_snapshots=None):
        return concurrent_validations(pooled_client, monkeypatch, (first, second), samples, after_snapshots)

    responses, initial_pids = validate_pair((original, READER), (original, OWNER), revise_and_revoke)
    for response in responses:
        assert_validation(response, True)

    current = ranked_reference(client, document_id, OWNER)
    assert current["fingerprint"] != original["fingerprint"]
    (stale, fresh), reused_pids = validate_pair((original, OWNER), (current, OWNER))
    assert reused_pids == initial_pids
    assert_validation(stale, False)
    assert_validation(fresh, True)
    responses, _ = validate_pair((current, READER), (current, outsider))
    for response in responses:
        assert_validation(response, False)

    stopped = []

    def disconnect_one(pids):
        stop_validation_connection(database, pids[0])
        stopped.append(pids[0])

    responses, _ = validate_pair((current, OWNER), (current, OWNER), disconnect_one)
    failed, succeeded = sorted(responses, key=lambda response: response.status_code, reverse=True)
    assert failed.status_code == 503
    assert failed.json() == {"detail": "Knowledge base unavailable"}
    assert_validation(succeeded, True)

    (owner, denied), recovered_pids = validate_pair((current, OWNER), (current, ungranted))
    assert_validation(owner, True)
    assert_validation(denied, False)
    [stopped_pid] = stopped
    assert stopped_pid not in recovered_pids
    assert engine.pool.checkedout() == 0
    durations, peaks = zip(*samples)
    print(f"concurrent validation samples={len(samples)} wall_ms_median={median(durations):.2f} "
          f"wall_ms_sample_sd={stdev(durations):.2f} peak_checkouts={max(peaks)} final_checkouts={engine.pool.checkedout()}")
