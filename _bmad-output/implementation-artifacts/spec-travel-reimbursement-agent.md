---
title: 'Grounded travel reimbursement and recoverable sandbox ticket'
type: 'feature'
created: '2026-11-28'
status: 'done'
route: 'dispatch'
baseline_commit: 'cbc6c95c9910cbea315d19a10fc3ad02f165da61'
review_loop_iteration: 0
context: ['{project-root}/AGENTS.md', '{project-root}/backend/knowledge/README.md']
---

<frozen-after-approval reason="human-owned intent">

## Intent

**Problem** — Robot can explain travel policy and save checklists, but an employee cannot complete a verifiable follow-up action.

**Approach** — Demonstrate one internal workflow for a missing travel receipt. Use the existing knowledge service to return a cited checklist, let the employee confirm a preview, and create a sandbox follow-up ticket with a public business number. Provide a runnable API demonstration and evaluation using synthetic data.

## Boundaries & Constraints

**Always** — Use the authenticated employee identity for retrieval and actions. Revalidate cited evidence and authorization before approval and execution. Bind approval to the exact persisted draft and its evidence. Treat a successful ticket lookup as evidence of delivery. Keep metadata-only business audit records separate from diagnostics.

**Never** — Send data to a live ticketing or model service during the demo, enable writes for anonymous chat sessions, or change existing channel behavior. The demo uses two employee identities and one approver in a dedicated synthetic workspace.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected behavior | Recovery |
| --- | --- | --- | --- |
| Missing receipt | Authorized employee, applicable policy | Return cited materials and a draft awaiting confirmation | Cancel before execution |
| Missing or conflicting evidence | Ambiguous receipt or conflicting applicable clauses | Ask for clarification or report insufficient evidence | No actionable draft |
| Unauthorized | Wrong employee, workspace, role, or revoked citation | Deny without exposing the draft, source body, or execution details | Reopen under valid permissions |
| Duplicate confirmation | Same draft, including concurrent requests | At most one sandbox ticket for the draft | Return the same business number once known |
| Unknown delivery | Sandbox committed, response lost, app restarted | Reconcile by persistent operation key and return original ticket | Keep outcome pending while unavailable |

</frozen-after-approval>

## Code Map

- `backend/knowledge/tests/test_policy_answers.py` and `tests/datasets/travel-reimbursement-questions.json` in the knowledge package provide the synthetic policy, expected fragments, and exact citation ordinals.
- `backend/knowledge/src/myproject_kb/ask_routes.py`, `policy_receipts.py` and `workflow.py` implement policy answers, receipt rules and citation revalidation. Reuse them rather than adding parallel retrieval or policy logic.
- `backend/knowledge/src/myproject_kb/api.py` authenticates service credentials and caller claims. `knowledge-runtime.mjs` retains fixed claims for existing chat. Derive demo identities from authenticated credentials on the server and keep the existing service boundary intact.
- `backend/knowledge/src/myproject_kb/runs_store.py` and `runs_migrations/` manage the dedicated PostgreSQL workflow store. Add an additive revision for the lifecycle, operation key and audit. Sandbox delivery and workflow status must have independently observable commits.
- `backend/knowledge/src/myproject_kb/agent_trace.py` provides diagnostic events. Correlate request or trace IDs with persisted task IDs without logging credentials or receipt bodies.

## Tasks & Acceptance

**Execution**

- [x] `backend/knowledge/tests/test_travel_ticket.py` — add a deterministic API evaluation using the existing policy fixture and a disposable database. Check returned citations and actual ticket rows, including timeout after commit, retries, and restart.
- [x] `backend/knowledge/src/myproject_kb/travel_ticket.py`, `api.py`, `runs_store.py`, and `runs_migrations/versions/0002_travel_ticket.py` — implement the bounded draft, confirmation, approval, execution and reconciliation flow. Use persisted unique keys and explicit state transitions.
- [x] `backend/knowledge/tests/test_travel_ticket.py` and `docs/travel-agent-demo.md` — verify authenticated identities, citation revocation, audit and correlation. Document setup, a copyable demo, evaluation metrics, and interview study prompts.

**Acceptance criteria**

- Given an employee request about a lost receipt, when the employee confirms the grounded preview and an authorized approver approves it, then the sandbox records one ticket and returns its business number.
- Given a service restart after a sandbox commit, when confirmation or result lookup is repeated, then the system recovers the existing ticket and records a correlated audit event without a second write.
- Given separate employees and an approver, when they use the same workflow, then the API demonstrates resource-level access control and records the permitted transitions with actor, subject, decision and outcome.
- Given the synthetic evaluation cases, when the documented evaluation command runs, then it reports versioned per-case outcomes, citation checks and latency. Measure token usage and cost only for runs configured with billable model calls.

## Implementation Notes

- Delivered the local FastAPI workflow, PostgreSQL sandbox with an independent commit, and a versioned synthetic evaluator. Before writing, recheck the employee and approver's citation access while holding the knowledge database write guard.
- Business audit events commit before diagnostic events are emitted. Both use the same request and draft identifiers. The response returns citation text and exact coordinates.
- Verified safe retry after empty lookup and lost receipt, cancellation, stale approval access, retained legacy work, and nine synthetic evaluation records. The demo guide includes a copyable API run and study prompts.

## Spec Change Log

## Review Triage Log

| Layer and finding | Verdict | Evidence and disposition |
| --- | --- | --- |
| Blind · revocation during delivery | High | The workflow row lock cannot block knowledge writes. Patch the final write boundary. |
| Blind · new conflict after draft | Low | The approved contract binds the action to an immutable evidence snapshot. Effective dates and supersession remain a production policy decision. |
| Blind · unusable citation links | Medium | A travel credential cannot call the knowledge document API. Return authorized excerpts and citation coordinates without broken URLs. |
| Blind · standalone clause retrieval | Medium | The candidate gate lacks loss terms. Patch strict receipt retrieval and test the standalone rule. |
| Blind · arbitrary diagnostic paths | Medium | Authenticated raw paths could reach persisted diagnostics. Use a fixed route label. |
| Blind · trace before business commit | Medium | The event order can present non-durable outcomes as durable. Emit after the business commit. |
| Blind · missing demo trace database | Medium | The trace writer requires an initialized store. Demonstrate initialization. |
| Blind · migration test starts at head | Medium | The normal eval starts at a migrated head. Verify an upgrade with seeded legacy data through the existing API. |
| Blind · structured failures omitted | Medium | The metric helper emits only after assertions. Emit actual pytest outcomes. |
| Edge · revocation during delivery | High | SQLite revocation can commit during PostgreSQL work. Patch the final write boundary. |
| Edge · pool waits on itself | Medium | The transaction held a pooled connection across another checkout. Patch connection ownership. |
| Edge · arbitrary URL trace text | Medium | Authenticated malformed path text reached the trace store. Use a fixed route label. |
| Edge · mixed itinerary and lost receipt | Medium | Classification suppresses incomplete itinerary when a receipt matches. Clarify in the travel workflow. |
| Edge · new revision with legacy tables | Medium | Generic revision checking accepts both revisions. Require the exact legacy stamp for the legacy shape. |
| Edge · versioned failures absent | Medium | A failed assertion bypasses metric emission. Patch the evaluator. |
| Verification · existing run API after upgrade | Medium | The regular workflow API test uses an unconfigured database. Add a disposable legacy API check. |
| Verification · pending GET with empty ledger | Medium | Recovery only exercised failed and nonempty lookup. Confirm that an empty GET cannot deliver. |
| Verification · revocation after approval check | High | The initial test revoked the source before approval. Add an execution-boundary case. |
| Verification · same-document conflict | Medium | The original fixture used two sources. Add distinct clauses within one document. |

## Design Notes

Use the sandbox service contract to exercise an unknown response after a commit. The demo entry point is the API with a copyable command sequence. The study guide follows three topics in order: retrieval evaluation, durable action execution, then identity and diagnostics.

## Verification

- Run the focused knowledge pytest evaluation against a disposable PostgreSQL instance and freshly initialized knowledge fixture.
- Run the full knowledge suite, then run the root backend acceptance command from AGENTS.md. Capture command, final output and exit code.
- Validate migration compatibility only in the disposable test environment subject to project authorization. No shared database is required.
