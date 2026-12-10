---
title: Web chat lifecycle and recoverable history
type: bugfix
ticket: ''
created: 2026-12-09
status: built
baseline_revision: c6c234ba1f1858f8762a13037435819451d7b0ad
route: full
route_source: auto
risk: high
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 2
context: [AGENTS.md, README.md, docs/local-console.md]
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Creating a chat writes an empty entry, but sending does not persist the first question until an answer succeeds. Changing views can end the stream and cancel generation, leaving no recoverable submitted question. Quick prompts fill the composer and are not an independent persistence path.

**Approach:** Make the first accepted send the persistence boundary and keep generation separate from viewer navigation. Success is a real browser send from a quick prompt that appears in the sidebar while the model is still running, stays visible after switching or reloading, and opens the saved transcript.

## Boundaries & Constraints

**Always:** Scope writes, recovery, cancellation, pinning and deletion to the signed-in account. Preserve the existing sender, model/tool/review path, SQLite data, and old clients. Keep approved replies as the only answers in model memory. Reuse the same submit path for quick prompts and text; selecting a prompt alone only fills the composer. Use a synthetic local model and temporary DB for verification.

**Never:** Create history for a blank draft; make a second model call solely for a title; replay unsafe or discarded draft content; silently restart jobs after a server restart; add archival; remove account-level reminders, other channels' records, existing test artifacts, or administrator data. No live model or configuration changes.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected behavior | Error handling |
|---|---|---|---|
| Draft | Press New Chat repeatedly or select a quick prompt without sending | Show an empty editable draft, no new SQLite/list entry | None |
| First send | Submit quick prompt or typed text | Atomically record the question and thread before generation; one sidebar row, loading marker and topic title | Invalid or rejected submissions do not create entries; repeat request ID never runs twice |
| Navigation | Switch thread, navigate away or reload mid-answer | Only detach the viewer; on return recover the active state or approved saved response | If the backend restarted, retain the submitted question as interrupted and offer explicit retry |
| Completion | Success, upstream/review failure, or explicit Stop | Durable completed, failed or cancelled state; clear loading marker; no blocked reply is saved | Failed/stopped questions remain visible; existing safe review/error copy remains distinct |
| Organization | Pin/unpin or confirm delete | Pinned first; order within each group by latest activity; ownership verified; existing legacy history supported | Missing or foreign ID returns the same not-found; active generation must finish or be stopped before deletion |

</frozen-after-approval>

## Code Map

- `backend/web-chat.mjs`, `console-api.mjs`: reuse authenticated `/api/chat`, same-origin writes, request caps and NDJSON. Existing stream closes currently abort; introduce an opt-in contract without changing old callers' frames.
- `backend/web-threads.mjs`, `console-fleet.mjs`, `reply.mjs`, `conversation.mjs`: reuse account-keyed SQLite, handled claims, reviewed-reply commit and scope cleanup. A new server-owned job is separate from a browser subscription; keep approved memory authoritative for completed answers.
- `backend/agent-trace.mjs` and the existing request logger: log persist and terminal result with correlation IDs and no user text or credentials. Distinguish transport disconnect from generation cancellation.
- `frontend/src/chat.js`, `chat-api.js`, `chat-transcript.js`, `chat-sidebar.jsx`, `chat-ui.jsx`, `frontend/dev.mjs`: reuse the composer pipeline, stream parser, sidebar/drawer and existing API proxy. Keep current view state separate from active-per-thread generation.

## Tasks & Acceptance

**Execution:**
- [x] `backend/web-chat.mjs`, `web-threads.mjs`, `console-api.mjs`, `console-fleet.mjs`, `reply.mjs`: add durable admission and resume/stop first; publish the final opt-in request/event and thread metadata contract in `docs/local-console.md` before frontend edits. Add account-scoped pin/delete, topic title, and terminal trace logging. Split code deliveries if needed for the repository size limit.
- [x] `backend/tests/account-http.test.mjs`, `console.test.mjs`, `agent-trace.test.mjs`: test with real HTTP, temporary SQLite and a controllable local model; cover disconnect, restart, duplicates, explicit stop, review failure, isolation, delete and legacy clients.
- [x] `frontend/src/chat.js`, `chat-api.js`, `chat-transcript.js`, `chat-sidebar.jsx`, `chat-sidebar.css`, `chat-ui.jsx`, `frontend/dev.mjs`: connect draft, generation status, recovery and menu actions; read all required UI guidance first. Frontend role owns layout, screenshots and build tests.
- [x] `frontend/tests/chat-workspace.test.mjs`, `chat.test.mjs`: replace assertions for empty entries with draft behavior; cover late responses, recovery state, pin/delete, errors and stale sidebar state.

**Acceptance Criteria:**
- Given a delayed synthetic reply, when a quick prompt is sent and another thread or page is opened, then the corresponding sidebar entry appears before any reply, the server finishes once, and reopening shows the approved response from storage.
- Given a first question about accommodation reimbursement, when the thread appears, then its title is a short topic phrase such as “出差住宿报销标准,” not the full interrogative; if no reliable topic is available, use a non-verbatim generic fallback.
- Given a desktop or narrow viewport, when the list is loading, empty, unavailable, forbidden or generating, then its state and available actions are distinguishable; no wrapping of core Chinese controls or new competing visual focus.

## Implementation Notes

- Initial browser acceptance passed with an isolated built frontend, synthetic model and SQLite. The same request logged saved, viewer disconnected and completed; SQLite held one approved turn. Evidence is under `../tmp/qa-web-chat/final/`; this is not a release verdict.
- Host backend tests (6 pytest entries including Node), focused HTTP/SQLite tests (26), frontend build and tests (98), and static quality passed on the first reviewed candidate. Preserve that candidate as an audited reverse patch in `../tmp/qa-web-chat/chat-lifecycle-product.patch`.

## Plan Change Log

- Loop 1: Real browser pass did not cover delay before admission or during history fetch. KEEP first-send atomic commit, owner scope, background generation, old-client compatibility, same request identity, synthetic-only QA and privacy-safe logs. Rework the follow-up as independently reversible role slices below P04, preserving passing evidence and rechecking each affected contract. Backend first: keep mixed-client retry/history and cleanup consistent, then frontend draft and async-state recovery, then public component/style cleanup. Do not deploy or mark this candidate built.

## Review Triage Log

| Finding | Verdict and evidence | Resolution lane |
| --- | --- | --- |
| New draft retains old input | Medium: `openNewDraft` does not reset the shared sender input. | Frontend draft slice |
| Stop before admission | Medium: two pre-admission 404s can show cancelled while asynchronous model settings still allow admission. | Align admission and frontend stop |
| Lost acknowledgement with 404 | High: status can precede admission; clearing the UUID allows a duplicate accepted first message. | Admission/reconciliation slice |
| First start frame lost | Medium: reconnect skips the state binding in `applySnapshot`; a second interruption leaves the accepted draft unbound. | Frontend reconciliation slice |
| Send during history load | Medium: delayed `loadHistory` replaces active DOM and busy state. | Frontend draft/history slice |
| Quiet refresh swallows list failures | Medium: quiet 403/503 skips all error state updates while stale rows or spinners stay visible. | Frontend history slice |
| Mixed old/new transcript order | Medium: history is emitted as independent arrays and the frontend concatenates them without chronological order. | Backend-first shared contract slice |
| Pin legacy changes recency | Medium: pin inserts legacy metadata with a current timestamp even though no new turn occurred. | Backend metadata slice |
| Delete misses scoped cleanup | Medium: delete bypasses existing scoped trace and follow-up context cleanup; actual account reminders must remain. | Backend cleanup slice |
| Split admission budgets | Medium: independent legacy and durable counters can exceed original request and concurrency budgets. | Backend admission slice |
| Ant internal styles and native retry button | Low: new styles reach library internals, and transcript creates bare buttons instead of public components. | Frontend UI slice |
| Structural bounds | Medium: large controller factories and the unsliced candidate exceed repository bounds. | Split and validate role slices before delivery |
| Missing implementation record | Medium: previous record covers only planning. | Append status now, final handoff after acceptance |

| Late callbacks clear a different pending UUID | Confirmed by overlapping sends. | Guarded by request identity and covered by UI tests. |
| Initial list adopts old thread during send | Confirmed with delayed list and admission. | Draft intent survives until acknowledgement or deliberate navigation. |
| Refresh lock survives navigation | Confirmed with two disconnected turns. | Invalidating the view releases its refresh lock. |
| Selecting the current thread clears its pending UUID | Confirmed after ambiguous send. | Preserve state on a no-op selection. |
| Failed Stop after EOF strands the composer | Confirmed with delayed stop. | Reconcile if the transport ended during Stop. |
| A delayed second retry can undo Stop | Confirmed in HTTP regression. | Compare saved attempt in the restart transaction. |
| Viewer can receive private frames after sign-out or expiry | Confirmed in session tests. | Revoke the subscription independently of the job. |
| Legacy disconnect releases capacity before cleanup | Confirmed with pending settings. | Release capacity in final cleanup. |
| Legacy claim collision admits an unusable durable request | Confirmed for admission and retry. | Reserve in the admission transaction. |

Final independent review accepted the nine follow-up corrections. The final host runs passed 108 frontend tests and all 6 backend pytest groups. The subsequent title-only change passed all 11 storage tests and the backend host suite again. Real browser acceptance, including mixed-protocol order, a lost first acknowledgement, sidebar polling errors and slow history, is in `../tmp/qa-web-chat/acceptance-dec10/`. Actual administrator ownership and completed legacy samples were checked read-only. The rollback bundle covers product files only. The aggregate working-tree patch exceeds the single-delivery size guideline. The existing React shell remains above 80 lines, shorter than baseline. No deployment or shared service restart took place.

## Design Notes

- Reuse existing SQLite and approved-answer storage, not separate worker infrastructure. Job ID equals the opt-in request ID; use owner-checked resume/stop and expose enough job metadata to recover after reload. Keep transaction boundaries explicit, including no success event before commit.
- Preserve existing thread IDs and titles where already in use. Compute a stable local title from intent words at first admission, not merely a clipped copy. No unreviewed text is persisted as an assistant message.

## Verification

**Commands:**
- `cd backend && ..\.venv\Scripts\python -m pytest` -- expected: exit 0 (including HTTP, storage, trace and Node tests).
- `cd frontend && npm run build && npm test` -- expected: exit 0 (including chat and shared contract consumers).
- `python scripts/check_quality.py` -- expected: no new violations.

**Browser:**
- Click a prefilled prompt, send, switch history and leave/reload with the synthetic model paused. Compare the sidebar, transcript, SQLite and terminal log; repeat with manual text, cancellation and failure. Check pin/delete and unauthorized access using only isolated accounts. Save and inspect desktop and narrow screenshots under `tmp/`.
