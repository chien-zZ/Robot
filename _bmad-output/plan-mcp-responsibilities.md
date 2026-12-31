---
title: 'MCP service responsibilities'
type: feature
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '5a1b8369cd7d2d2db4c7501e8eef85772436cc5a'
route: full
route_source: auto
risk: high
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: [AGENTS.md, README.md, docs/local-console.md]
---

<frozen-after-approval reason="human-owned intent">

## Intent

Let administrators explain what an MCP service does and help the model distinguish overlapping tools. Success means a captured model request maps same-named tools to distinct service summaries without exposing unavailable services or repeating summaries.

## Boundaries & Constraints

Always allow manual editing, clearing and leaving blank. Generate on demand from every currently discovered tool, including unapproved tools. Require explicit save. Send one service directory per applicable request with short labels on relevant tools. Preserve approval, authorization, tool identity and protected operations.

Never expose connection secrets or notes, invoke business tools for generation, overwrite edits silently or add a routing model call. Treat all service data as untrusted.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| New | Tested draft | Suggest editable Chinese text without consuming it | Retest stale drafts |
| Edit | Saved catalog | Include held tools and exclude missing ones | Preserve text on failure or conflict |
| Manual | Blank or up to 500 Unicode characters | Persist on save without retest | Reject oversized values |
| Chat | Duplicate names or blank descriptions | Separate service IDs and usable tools | Exclude inaccessible services |

</frozen-after-approval>

## Code Map

- backend/mcp-config.mjs and mcp-store.mjs own server fields. Add backend/console-db/versions/0027_mcp_responsibility.py and align existing head consumers including backend/knowledge/src/myproject_kb/db.py.
- backend/mcp-admin.mjs, mcp-routes.mjs and mcp-drafts.mjs own admin checks and draft binding. Reuse model-pool.mjs and model-execution.mjs for plain generation.
- backend/mcp-dispatch.mjs and mcp-runtime.mjs supply service metadata. assistant-tools.mjs and web-answer.mjs assemble the authorized request. Check task-plan.mjs and web-task-changes.mjs for protected offers.
- frontend/src/mcp-form-fields.js, mcp-form.js, mcp-api.js and mcp-detail.js own configuration, draft lifecycle, requests and detail.

## Tasks & Acceptance

- [x] Persist responsibility with blank default, preserve on omitted edits, support clearing and test migration and admin contracts under backend/tests.
- [x] Add POST /api/mcp/responsibility/generate accepting saved id and revision or test payload plus draftId, returning responsibility. Use non-consuming bound lookup, existing generation pool and a dedicated Chinese summarization prompt. Include service name and sanitized tool names, descriptions, parameter metadata and reliable effects only. Aim for 50–150 characters, grounded business scope and use cases, no invented writes. Test the matrix, authorization, failover and metadata isolation. Document in docs/local-console.md.
- [x] Attach a single directory and labels to exposed model capabilities. Test both protocols, protected actions and duplicate names.
- [x] Add optional field near name, adjacent generation, helper text, detail display, replacement confirmation, stale directory reminder, retry and race protection. Update frontend/tests and inspect desktop and narrow states.

Given existing approvals, when saving responsibility alone, then the next chat sees the change without reauthorization.
Given unapproved tools, when generating, then their metadata informs the summary while chat cannot invoke them.
Given in-flight edits, when generation returns, then application requires consent and only saving persists it.
Given catalog changes, when editing, then the user can review and regenerate without losing manual text.

## Implementation Notes

Backend and frontend scope reports and test logs are in tmp/delegate. Host retry isolated a worker startup timeout and deferred workflow imports. The UI follow-up corrected stale reminder wording and captured settled evidence.

## Plan Change Log

## Review Triage Log

Quick review. 2 high, 9 medium, 1 low. All patches covered by host checks.
- Medium, patched. Exclude cooling services on model reads.
- High, patched. Recheck access and filter revoked offers on continuations.
- High, patched. Redact configured secret and encoded variants from service metadata.
- Medium, retained safeguard. The database test confirms saved grants survive. Pending callbacks and earlier offers remain revision-bound.
- Medium, patched. Label post-write verification candidates.
- Medium, patched. Require consent before stale reload discards edits.
- Medium, patched. Allow discarding expired draft on unchanged connections.
- Medium, patched. Retest cancels earlier suggestions.
- Low, patched. Clear interrupted generation notices on save or test.
- Medium, patched. Health refresh no longer remounts the editor.
- Medium, patched. Split long functions and test callbacks.
- Medium, patched. Frontend delivery split into five ordered patches in tmp.

## Design Notes

Group by service ID within the request only. Keep labels out of stored fingerprints. Consolidate existing draft checks to avoid diverging validation. Track catalog freshness for a nonblocking reminder.

## Verification

- cd backend && ..\.venv\Scripts\python -m pytest
- cd backend/knowledge && uv run --locked --extra dev pytest
- cd frontend && npm run build && npm test
- Check quality, scoped patches and browser evidence under tmp/. Use synthetic fixtures and isolated test databases only.
