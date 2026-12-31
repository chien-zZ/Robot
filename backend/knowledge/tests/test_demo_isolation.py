import os
import subprocess
import sys

from conftest import TOKEN
from myproject_kb import api


def test_direct_ticket_routes_require_demo_opt_in(monkeypatch):
    from myproject_kb.travel_ticket import IDENTITIES, PREFIX

    monkeypatch.setattr(api, "require_current", lambda _: None)
    monkeypatch.setattr(api, "run_engine", lambda _: object())
    for actor in IDENTITIES:
        name = actor.upper().replace("-", "_")
        monkeypatch.setenv(f"MYPROJECT_KB_TRAVEL_{name}_TOKEN", f"synthetic-travel-{actor}-only")
    for value in ("true", "1"):
        monkeypatch.setenv("ROBOT_TRAVEL_DEMO", value)
        app = api.create_app("unused", TOKEN)
        assert (PREFIX in {route.path for route in app.routes}) == (value == "1")


def test_disabled_worker_starts_and_rejects_private_frames_without_demo_imports():
    completed = subprocess.run(
        [sys.executable, "-B", "-c", """
import asyncio
import io
import json
import sys
from types import SimpleNamespace
from unittest.mock import patch

for name in ("travel_worker", "travel_ticket"):
    sys.modules["myproject_kb." + name] = None

from myproject_kb import api, internal_request

def feed_frame(*, target, args, daemon):
    inbox = args[2]
    return SimpleNamespace(start=lambda: inbox.put_nowait(({"id": 1, "travel": True}, b"{}")))

frames = []
def capture_frame(output, header, body=b""):
    frames.append((header, json.loads(body) if body else None))
    if "id" in header:
        raise asyncio.CancelledError

with patch.object(api, "require_current"), patch.object(api, "run_engine"), \
     patch.object(internal_request, "configured_database", return_value="unused"), \
     patch.object(internal_request, "run_engine", side_effect=AssertionError("Created a travel engine")), \
     patch.object(internal_request, "Thread", side_effect=feed_frame), \
     patch.object(internal_request, "write_frame", side_effect=capture_frame):
    asyncio.run(internal_request.main(io.BytesIO(), None))

ready, rejected = frames
assert ready == ({"ready": True}, None)
assert "langgraph.graph" not in sys.modules
assert "langsmith" not in sys.modules
assert rejected[0]["status"] == 403
assert rejected[1]["error"]["code"] == "TRAVEL_DENIED"
"""],
        env={**os.environ, "ROBOT_TRAVEL_DEMO": "0", "ROBOT_TRAVEL_SIGNING_KEY": "a" * 64,
             "MYPROJECT_KB_SERVICE_TOKEN": TOKEN},
        input="", capture_output=True, text=True, timeout=30,
    )
    assert completed.returncode == 0, completed.stderr
