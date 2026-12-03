---
title: 'Immediate and interruptible web chat turns'
type: 'feature'
created: '2026-12-02'
status: 'in-progress'
baseline_commit: 'f90b2829e0d20f8d6b5bbf350c61a75cec612058'
route: 'dispatch'
review_loop_iteration: 0
context: ['{project-root}/AGENTS.md']
---

<frozen-after-approval reason="human-owned intent">

## Intent

The browser currently waits for a complete JSON answer before displaying either speaker. Make sending immediate, show observed work while waiting, and display publishable answer text in the same turn as it arrives. Remove the playback timer.

## Boundaries & Constraints

Web conversation only. No branching, automatic replay, business-object editing, raw reasoning or administrative traces. Preserve Markdown sanitation, sources opening separately, same-origin protections, and reminder polling. Do not silently change the delivery policy of any channel.

## I/O & Edge-Case Matrix

| Scenario | Input / state | Expected behavior | Recovery |
|---|---|---|---|
| Send | Valid text, button or Enter | Insert user message and assistant slot immediately; clear input | Do not submit on IME confirmation or Shift+Enter |
| Work | Zero or more observed steps | Show neutral waiting text or expanded, allowlisted events; counts must come from results | Never infer a step from elapsed time |
| Body | First nonblank publishable text | Collapse work once; offer 查看过程 · N 步 only for nonzero N | Keep a manually reopened list open |
| Stop or disconnect | Pending or partial turn | Keep received text; distinguish deliberate stop, incomplete connection, and backend error | Permit another message; ignore late events |
| Message actions | Copy text; edit latest user question | Copy original user text or answer body only; edit in draft, cancel unchanged; send revision to regenerate | No editing mid-generation; no undo of earlier real-world actions |

Stream actual body deltas for all generated web answers without waiting for whole-answer review. Preparation may precede generation. No simulated playback. Stop/disconnect preserve text. A safety block on unpublished text stops further output; if published body is affected and no safe span can be identified, replace only that assistant body with an explicit safety notice. State factual corrections explicitly. No raw reasoning or internal calls appear as body text.

</frozen-after-approval>

## Code Map

- `frontend/chat.html`, `frontend/src/chat.js`, `frontend/src/chat.css`: reuse composer, input handling and safe Markdown renderer; replace `showReply` and delayed append. Use stable turn elements, not the last child: reminders may arrive during generation.
- `backend/console-api.mjs`, `backend/web-chat.mjs`: public POST, validation, cookie, in-flight guard and HTTP serializer. Default JSON and reminder GET have existing consumers; opt into events without double-ending the response.
- `backend/console-fleet.mjs`, `backend/reply.mjs`, `backend/conversation.mjs`: production web channel uses shared review, ordered conversation memory and delivery. Do not bypass these with the channel-less test path. Stop is not a business rollback.
- `backend/reply-review.mjs`, `backend/search-review.mjs`, `backend/web-answer.mjs`: approval may replace facts, links or the entire answer; use observed lifecycle boundaries, not trace payloads, for public steps.

## Tasks & Acceptance

- [ ] `backend/console-api.mjs`, `backend/web-chat.mjs`: negotiate an ordered stream with terminal success/error, preserve pre-stream HTTP failures, handle early disconnect and release a pending turn.
- [ ] `backend/console-fleet.mjs`, `backend/reply.mjs`: propagate web-only progress and cancellation to real work and the agreed publication boundary; preserve other consumers' behavior. Keep revision semantics consistent with conversation context.
- [ ] `frontend/src/chat.js`, `frontend/chat.html`, `frontend/src/chat.css`: render scoped turn actions, progress disclosure, Markdown and distinct terminal states. Reuse existing design tokens; transcript then composer on wide and narrow screens. The current answer is the focal point.
- [ ] `backend/tests/console.test.mjs`, `frontend/tests/chat.test.mjs`: exercise the production channel with controlled upstream results, chunk boundaries and late events, plus edit/cancel/copy and compatibility regressions.

Given a paused upstream after the first body delta, the visitor can read it before completion. Given a safety block affecting published text, then only the affected answer is withdrawn. Given reminder polling during a turn, when more text arrives, then only the owning assistant message changes. Given screen-reader or keyboard navigation, when steps update, then focus is not stolen and controls retain accessible names. Given a stopped or dropped connection, when a new turn starts, then a late event cannot overwrite its state.

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Verification

- `cd backend && npm test && ..\.venv\Scripts\python -m pytest` and `cd frontend && npm run build && npm test`: expect zero exit codes. Use local controlled model/HTTP responses, not real private messages.
- Verify real browser rendering on desktop and narrow screens (empty, delayed, progress, body, stopped, failed). Save and inspect screenshots in `tmp/`; check Chinese labels, borders/scrolling, control proportions and visual hierarchy. Deliver reversible increments within repository limits.
