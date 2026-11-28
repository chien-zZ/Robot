# Travel reimbursement follow-up demo

An employee can preview a cited checklist for a lost travel receipt, confirm the exact preview, and receive a sandbox ticket after a separate approver approves it. The demo uses the `travel-demo` workspace, two employee credentials, one approver credential, and the synthetic travel policy used by the knowledge tests.

## Run the API demo

Use Node.js for the evaluation's diagnostics fixture, Python 3.12 with uv, and a disposable PostgreSQL database. From the repository root in PowerShell, replace the sample database URL with your disposable database URL. The workflow migration checks that the database is empty or dedicated to workflow storage.

```powershell
Set-Location backend/knowledge
uv sync --locked --extra dev
$env:MYPROJECT_KB_RUN_DATABASE_URL = 'postgresql+psycopg://demo:demo@127.0.0.1:55488/robot_travel_demo'
uv run --locked --extra dev python -m myproject_kb.runs_migrate
```

Run the following from the same directory. The in-process HTTP client calls the FastAPI routes directly. The script creates a fresh SQLite knowledge fixture and writes one synthetic ticket to the disposable PostgreSQL sandbox.

```powershell
@'
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient
from myproject_kb.api import create_app
from myproject_kb.db import migrate

sys.path.insert(0, "tests")
from test_policy_answers import CASES, POLICY

service = "synthetic-service-token-only"
tokens = {
    "employee-a": "synthetic-travel-employee-a-only",
    "employee-b": "synthetic-travel-employee-b-only",
    "approver": "synthetic-travel-approver-only",
}
for name, token in tokens.items():
    os.environ[f"MYPROJECT_KB_TRAVEL_{name.upper().replace('-', '_')}_TOKEN"] = token

def bearer(name):
    return {"Authorization": f"Bearer {tokens[name]}"}

def checked(response):
    response.raise_for_status()
    return response.json()

with TemporaryDirectory() as target:
    directory = Path(target)
    os.environ["MYPROJECT_KB_MODEL_ENV_FILE"] = str(directory / "empty.env")
    (directory / "empty.env").touch()
    for model in ("CHAT", "EMBEDDING"):
        os.environ[f"MYPROJECT_KB_{model}_ENABLED"] = "false"
    knowledge = directory / "knowledge.sqlite"
    migrate(knowledge)
    with TestClient(create_app(knowledge, service)) as api:
        checked(api.post("/v1/documents", params={"filename": "travel.md", "visibility": "workspace"},
                         headers={"Authorization": f"Bearer {service}", "X-KB-Workspace": "travel-demo",
                                  "X-KB-Principal": "fixture-admin", "X-KB-Role": "writer",
                                  "Content-Type": "application/octet-stream"}, content=POLICY.encode()))
        question = next(case["question"] for case in CASES if case["id"] == "lost-fare")
        preview = checked(api.post("/v1/travel-ticket", headers=bearer("employee-a"), json={"request": question}))
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        path = f"/v1/travel-ticket/{preview['draft_number']}"
        ack = {"digest": preview["digest"]}
        assert api.get(path, headers=bearer("employee-b")).status_code == 404
        assert checked(api.post(path + "/confirm", headers=bearer("employee-a"), json=ack))["status"] == "confirmed"
        assert checked(api.get(path, headers=bearer("approver")))["digest"] == ack["digest"]
        result = checked(api.post(path + "/approve", headers=bearer("approver"), json=ack))
        assert result["status"] == "delivered"
        assert checked(api.get(path, headers=bearer("employee-a")))["ticket_number"] == result["ticket_number"]
        print(result["ticket_number"])
'@ | uv run --locked --extra dev python -X utf8 -
```

A draft is identified by a `TRD-` business number. Its acknowledgment digest covers the draft number, employee, workspace, checklist, receipt topic, version, and citation fingerprints. The employee can POST the same digest to `/cancel` before approval. A successful approval sets the draft to `pending` and begins sandbox delivery. If delivery is uncertain, GET the draft to reconcile by looking up the existing ticket, or retry confirmation or approval to also resume delivery. A successful lookup returns the original `TRV-` business number. While the sandbox is unavailable, the outcome remains `pending`.

The travel routes derive the actor and workspace from their own credentials. The standard knowledge service credential seeds the fixture through the existing document upload endpoint. The policy checklist is extractive and sandbox delivery stays in PostgreSQL.

## Run the evaluation

```powershell
$env:MYPROJECT_KB_TRAVEL_TEST_DATABASE_URL = $env:MYPROJECT_KB_RUN_DATABASE_URL
uv run --locked --extra dev pytest -s tests/test_travel_ticket.py
uv run --locked --extra dev pytest
```

The focused suite prints `travel-ticket-v1` JSON records with the case ID, outcome, and elapsed milliseconds for local requests and assertions. Successful cases also report citation ordinals or ticket counts when checked. Pytest exits nonzero on failure. The suite checks real PostgreSQL rows, including a commit followed by a lost response, temporary lookup failure, app recreation, and concurrent retries. It uses a fresh synthetic knowledge fixture for each test. Token usage and cost apply to billable model calls. This demo makes zero model calls.

Run `uv run --locked --extra dev pytest -s tests/test_travel_ticket.py -k unknown_delivery` to demonstrate diagnostic correlation. This test initializes the local trace using Robot’s Node trace helper and checks that the recovery audit row’s request ID and draft number match the diagnostic event’s trace ID and draft number. It also verifies that the event has no captured body.

## Interview study prompts

1. **Retrieval evaluation.** Why do these cases assert citation ordinals, required fragments, and excluded fragments? What a-priori cases would establish acceptable refusal behavior for ambiguous receipts and competing policies?
2. **Durable action execution.** Which writes are observable after the sandbox commits and before the workflow learns the result? How do the operation key and the lookup handle a repeated confirmation?
3. **Identity and diagnostics.** What does the credential prove about the caller, and what still needs checking on a draft and its sources? How can the audit and trace correlate a recovery without capturing receipt content or credentials?
