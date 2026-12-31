---
title: 'Web session management and per-application OAuth lifetimes'
type: feature
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '43384f16d94a004fa4ec57156eeb359e53d8297b'
route: full
route_source: auto
risk: high
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: [README.md, docs/local-console.md, AGENTS.md]
---

<frozen-after-approval reason="human-owned intent">

## Intent

**Problem:** Ordinary logins last eight hours at most and disappear on server restart. Admins cannot distinguish active users or sign them out. Main uses provider expiry alone for personal OAuth.
**Approach:** Deliver one administrative capability spanning persistent web logins, presence, forced sign-out and individual application limits.
**Success:** A 24-hour login survives a restart, fails at the deadline or immediately after revocation, and has no effect on an independent CRM authorization.

## Boundaries & Constraints

**Always:** Global web default 168 hours, per-application OAuth default 720. Offer 24, 72, 168, 336, 720 hours in order with days in parentheses. Apply changes to future issuances. Count valid sessions separately from activity within five minutes.
**Never:** Extend deadlines on use, change temporary passes or manual tokens, revoke personal grants on web sign-out, or copy uncommitted work from another branch.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| Policy | unsupported hours or non-admin | unchanged | validation or forbidden |
| Web | inactive six minutes | offline with valid sessions still revocable | expired sessions excluded |
| Sign-out | confirmed other account | invalidate all web sessions and audit actor | forbid self and unauthorized requests |
| OAuth | short provider token | renew only within grant deadline if supported | reconnect when renewal unavailable or rejected |

</frozen-after-approval>

## Code Map

- backend/console-auth.mjs owns cookie issuance, liveness and version checks. Preserve temporary session callbacks. backend/account-management.mjs already fences admin mutations.
- backend/console-api.mjs exposes user management. backend/console-db/versions/0027_account_audit.py is the prior head. Do not edit it.
- backend/mcp-connections.mjs exchanges codes and replaces grants. Main discards refresh credentials. Reuse the encrypted store and transport.
- frontend/src/admin-users-api.js, users.js, users-table.js, users-dialogs.js and mcp-form-fields.js own existing workflows.

## Tasks & Acceptance

**Execution:**
- [x] backend/console-db/versions/ and backend/console-accounts.mjs add durable policy, hashed session lookup, activity and expiry. Update database head assertions in backend/tests/.
- [x] backend/console-auth.mjs and backend/console-api.mjs expose validated admin settings, user presence and sign-out. Preserve logout, credential changes, stream cancellation and session capacity.
- [x] backend/mcp-store.mjs and backend/mcp-connections.mjs persist application hours, enforce absolute deadlines, protect refresh secrets, serialize renewal and fence stale grant replacements. Document in docs/local-console.md.
- [x] frontend/src/users.js, users-table.js, users-menu.js, admin-users-api.js and auth.js expose policy, presence, confirmed sign-out and session rechecks on both web surfaces.
- [x] frontend/src/mcp-form.js and mcp-form-fields.js round-trip individual settings using the backend options.
- [x] backend/tests/ and frontend/tests/ exercise the matrix, real disposable PostgreSQL, simulated OAuth provider, multi-session activity and admin failure states.

**Acceptance Criteria:**
- Given two signed-in browsers, when an admin signs the account out, then both lose protected access, active streams end, one audit event exists and a new login works.
- Given a persistent login, when restarting the service or crossing the 30-day timer range, then the saved absolute deadline still controls access.
- Given two applications with different settings, when refreshing one, then neither deadline moves and no provider secret reaches the browser.
- Given a disconnected admin page, when retrying, then failures are distinguishable from empty or forbidden states and successful updates survive reload.

## Implementation Notes

- User approved the plan and Alembic upgrades exclusively on disposable test databases. No other controlled operation is approved. Implement sequentially within the assigned role only. Backend reports its API contract for the frontend.

Implemented the backend scope for persistent web sessions, administrator sign-out, presence tracking, and per-application OAuth lifetimes.

### Frontend API contract

| Endpoint | Contract |
|---|---|
| `GET /api/admin/session-policy` | `{ hours, options: [{ hours, label }] }` |
| `POST /api/admin/session-policy` | Submit `{ hours }`, receive the updated policy |
| `GET /api/admin/users` | Each user gains `sessionCount`, `lastActiveAt`, `online` |
| `POST /api/admin/users/:id/sign-out` | Submit `{ confirmed: true }`, receive `{ ok: true }` |
| `GET /api/mcp` | Adds `oauthHourOptions`, `defaultOAuthHours` |
| MCP test, save and server responses | Top-level `oauthHours` |

The new audit event is `sessions_revoked`. Background `/api/me` checks do not advance activity. Temporary passes retain their existing lifetime.


Host tests passed with revision 0029_account_session_revocation. Read the repository paths relative to the project root, one level above frontend. Use the required UI skills including taste and Apple HIG per AGENTS.md. Preserve independent reversible slices and save evidence under project tmp/.

## Plan Change Log

## Review Triage Log

Quick review, 2 high, 3 medium, 2 low. All addressed.
- High, patch. Independent observers now recheck session state every 250 ms and before final delivery. Regression tests cover separate instances and durable terminal frames.
- High, patch. Password changes recheck session inside the serialized write transaction.
- Medium, patch. Pending MCP proposals refresh before grant revalidation. Tests cover expiry before review.
- Medium, patch. Transient provider failure retains credentials and returns 503 MCP_OAUTH_RETRY with retry UI.
- Low, patch. Test endpoint echoes oauthHours. Roundtrip tests cover the contract.
- Medium, patch. Extracted policy and mutation helpers to meet P02.
- Low, patch. Root handoff now records implementation and test evidence.

## Design Notes

Use database time or a consistent injected clock. A single Node timer cannot represent 720 hours. Bound each wake-up and recheck. Count sessions as sessions, since a browser cookie cannot reliably identify physical devices. Keep policy options server-owned. Reuse existing audit and OAuth validation. Split work into reversible increments within the same requirement.

## Verification

- cd backend && ..\.venv\Scripts\python -m pytest
- cd frontend && npm run build && npm test
- python scripts/check_quality.py
- Inspect desktop and narrow browser screenshots in tmp/ for populated, empty and failure states, plus revocation and re-login. Require successful commands and visual acceptance.
