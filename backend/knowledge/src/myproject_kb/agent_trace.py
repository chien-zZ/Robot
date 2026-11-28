"""Write knowledge-service diagnostics to the local Robot trace database."""

import json
import re
import sqlite3
from contextlib import closing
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


def _connect(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True, timeout=0.1)
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA secure_delete=ON")
    return db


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
    db.execute("BEGIN IMMEDIATE")
    if db.execute("SELECT revoked FROM knowledge_trace WHERE id=?", (trace_id,)).fetchone() == (1,):
        status = "cleared"
    else:
        used = db.execute("SELECT coalesce(sum(bytes),0) FROM body").fetchone()[0]
        status = "over_limit"
        if used + size <= capacity:
            db.execute("INSERT INTO body VALUES (?,?,?)", (event_id, content, size))
            status = "stored"
    db.execute("UPDATE event SET body_status=? WHERE id=?", (status, event_id))
    db.commit()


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
        with closing(_connect(path)) as db:
            db.execute("INSERT INTO event VALUES (?,?,?,?,?,NULL,?,?)",
                       (event_id, trace_id, _now(), stage, status, json.dumps(detail), state))
            db.commit()
            if state == "write_failed":
                _body_status(db, trace_id, event_id, content, size, capacity)
    except (sqlite3.Error, OSError, ValueError, TypeError, RecursionError):
        return


def _capacity(path):
    default = 64 * 1024 * 1024
    try:
        settings = json.loads(path.with_name("settings.json").read_text(encoding="utf-8"))
        return int(settings.get("agentTrace", {}).get("capacity", default))
    except (OSError, ValueError, TypeError, AttributeError):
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
        with closing(_connect(path)) as db:
            if not linked:
                db.execute("INSERT INTO trace VALUES (?,?,NULL,'knowledge','knowledge',NULL)", (trace_id, _now()))
                db.execute("INSERT INTO knowledge_trace(id) VALUES (?)", (trace_id,))
                db.commit()
    except (sqlite3.Error, OSError, ValueError):
        return await work()
    token = _active.set((path, trace_id, _capacity(path)))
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
                with closing(_connect(path)) as db:
                    db.execute("UPDATE trace SET ended=? WHERE id=?", (_now(), trace_id))
                    db.commit()
            except (sqlite3.Error, OSError, ValueError):
                pass


def enqueue_trace_cleanup(db):
    db.execute("INSERT INTO trace_cleanup DEFAULT VALUES")


def drain_trace_cleanup(database):
    """Retry committed document invalidations without changing their trace cutoff."""
    try:
        with connect(database, readonly=True) as db:
            if not db.execute("SELECT 1 FROM trace_cleanup LIMIT 1").fetchone():
                return True
        # Read the clock after taking the knowledge write lock. Every included
        # document change has committed by then, including during startup recovery.
        with write_transaction(database) as db:
            db.execute("UPDATE trace_cleanup SET cutoff=? WHERE cutoff IS NULL", (_now(),))
            last_id, cutoff = db.execute("SELECT max(id), max(cutoff) FROM trace_cleanup").fetchone()
        if last_id is not None:
            _clear_knowledge_traces(database.with_name("agent-trace.sqlite3"), cutoff)
            with write_transaction(database) as db:
                db.execute("DELETE FROM trace_cleanup WHERE id<=?", (last_id,))
        return True
    except (sqlite3.Error, OSError, RuntimeError, ValueError):
        return False


def _clear_knowledge_traces(path, cutoff):
    try:
        path.stat()
    except FileNotFoundError:
        return
    with closing(_connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""
            UPDATE knowledge_trace SET revoked=1
            WHERE id IN (SELECT id FROM trace WHERE started<=?)
        """, (cutoff,))
        selection = "SELECT id FROM event WHERE trace_id IN (SELECT id FROM knowledge_trace WHERE revoked=1)"
        db.execute(f"DELETE FROM body WHERE id IN ({selection})")
        db.execute(f"UPDATE event SET body_status='cleared' WHERE body_status='stored' AND id IN ({selection})")
