"""Write knowledge-service diagnostics to the managed Robot database."""

import json
import re
import os

import psycopg
from contextvars import ContextVar
from time import time_ns
from uuid import uuid4

from .db import connect, write_transaction

_active = ContextVar("agent_trace", default=None)
_request_id = ContextVar("agent_trace_request_id", default=None)
_SECRET = re.compile(r'authorization|cookie|api.?key|secret|password|qr.?code|token$', re.I)
_URL = re.compile(r"""https?://[^\s"'<>\\]+""", re.I)


def current_trace_id():
    return _request_id.get()


def _now():
    return time_ns() // 1_000_000


def _safe_payload(value, secret):
    if isinstance(value, dict):
        return {
            name: "[redacted]" if _SECRET.search(name) and not name.endswith("_tokens")
            else _safe_payload(item, secret)
            for name, item in value.items() if name != "encrypted_content"
        }
    if isinstance(value, list):
        return [_safe_payload(item, secret) for item in value]
    if isinstance(value, str):
        if secret:
            value = value.replace(secret, "[redacted]")
        value = _URL.sub(lambda match: re.sub(
            r"[?#].*$", "[redacted]", re.sub(r"//[^/]+@", "//[redacted]@", match[0])
        ), value)
        value = re.sub(
            r'("(?:authorization|cookie|api.?key|secret|password|qr.?code|[^"]*token)"\s*:\s*)"[^"]*"',
            r'\1"[redacted]"', value, flags=re.I,
        )
        value = re.sub(r"\bBearer\s+[\w.~/+=-]+", "Bearer [redacted]", value, flags=re.I)
    return value


def _body_status(db, trace_id, event_id, content, size, capacity):
    db.execute("SELECT pg_advisory_xact_lock(4411083)")
    if db.execute("SELECT revoked FROM trace WHERE id=%s", (trace_id,)).fetchone()["revoked"]:
        status = "cleared"
    else:
        used = db.execute("SELECT coalesce(sum(bytes),0) AS used FROM body").fetchone()["used"]
        status = "over_limit"
        if used + size <= capacity:
            db.execute("INSERT INTO body VALUES (%s,%s,%s)", (event_id, content, size))
            status = "stored"
    db.execute("UPDATE event SET body_status=%s WHERE id=%s", (status, event_id))


def record(stage, status, *, payload=None, secret="", **detail):
    active = _active.get()
    if active is None:
        return
    path, trace_id, capacity = active
    try:
        content = json.dumps(_safe_payload(payload, secret), ensure_ascii=False) if payload is not None else None
        size = len(content.encode()) if content is not None else 0
        state = "not_captured" if content is None else "over_limit" if size > 2 * 1024 * 1024 else "write_failed"
        if content is not None:
            detail["bytes"] = size
            detail["originalBytes"] = len(json.dumps(payload, ensure_ascii=False).encode())
            detail["fields"] = [field for field in ("model", "messages", "choices") if field in payload]
        event_id = str(uuid4())
        with connect(path) as db:
            db.execute("INSERT INTO event(id,trace_id,at,stage,status,detail,body_status) VALUES (%s,%s,%s,%s,%s,%s,%s)",
                       (event_id, trace_id, _now(), stage, status, json.dumps(detail), state))
            db.commit()
        if state == "write_failed":
            with connect(path) as db:
                _body_status(db, trace_id, event_id, content, size, capacity)
    except (psycopg.Error, OSError, ValueError, TypeError, RecursionError):
        return


def _capacity():
    default = 64 * 1024 * 1024
    try:
        return int(os.getenv("MYPROJECT_KB_TRACE_CAPACITY", default))
    except ValueError:
        return default


async def trace_request(path, parent, route, work):
    linked = re.fullmatch(r"[0-9a-f-]{36}", parent or "") is not None and route == "/v1/evidence"
    trace_id = parent if linked else str(uuid4())
    request_token = _request_id.set(trace_id)
    try:
        return await _trace_request(path, route, work, linked, trace_id)
    finally:
        _request_id.reset(request_token)


async def _trace_request(path, route, work, linked, trace_id):
    try:
        with connect(path) as db:
            if not linked:
                db.execute("INSERT INTO trace(id,started,platform,slot) VALUES (%s,%s,'knowledge','knowledge')", (trace_id, _now()))
                db.execute("INSERT INTO knowledge_trace(id) VALUES (%s)", (trace_id,))
            elif not db.execute("SELECT 1 FROM knowledge_trace WHERE id=%s", (trace_id,)).fetchone():
                return await work()
    except (psycopg.Error, OSError, ValueError):
        return await work()
    token = _active.set((path, trace_id, _capacity()))
    start = _now()
    try:
        response = await work()
        record("knowledge.request", "complete", route=route, http=response.status_code, ms=_now() - start)
        return response
    except Exception:
        record("knowledge.request", "failed", route=route, ms=_now() - start)
        raise
    finally:
        _active.reset(token)
        if not linked:
            try:
                with connect(path) as db:
                    db.execute("UPDATE trace SET ended=%s WHERE id=%s", (_now(), trace_id))
            except (psycopg.Error, OSError, ValueError):
                pass


def enqueue_trace_cleanup(db):
    db.execute("INSERT INTO trace_cleanup(cutoff) VALUES (%s)", (_now(),))


def drain_trace_cleanup(database):
    """Revoke captured bodies in the same database as the document invalidation."""
    try:
        with write_transaction(database) as db:
            if not db.execute("SELECT 1 FROM trace_cleanup LIMIT 1").fetchone():
                return True
            db.execute("SELECT pg_advisory_xact_lock(4411083)")
            cutoff = db.execute("SELECT max(cutoff) AS cutoff FROM trace_cleanup").fetchone()["cutoff"]
            db.execute("""
                UPDATE trace SET revoked=true WHERE started<=%s AND id IN (SELECT id FROM knowledge_trace)
            """, (cutoff,))
            selection = "SELECT id FROM event WHERE trace_id IN (SELECT id FROM trace WHERE revoked)"
            db.execute(f"DELETE FROM body WHERE id IN ({selection})")
            db.execute(f"UPDATE event SET body_status='cleared' WHERE body_status='stored' AND id IN ({selection})")
            db.execute("DELETE FROM trace_cleanup")
        return True
    except (psycopg.Error, OSError, RuntimeError, ValueError):
        return False
