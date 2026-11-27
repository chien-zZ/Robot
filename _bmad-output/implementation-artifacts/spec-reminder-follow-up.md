---
title: 'Reschedule reminders in conversation'
type: 'bugfix'
created: '2026-11-27'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent">

## Intent

A user can say “改到11点” after scheduling a private reminder. An immediate follow-up to a successful reminder receipt updates that same pending reminder. After an intervening topic, ask for confirmation when there is one pending candidate and ask the user to identify it when there are several. Keep the existing ownership, review, and commit checks and only report success after saving. A clock-only change keeps the original date in Beijing time. If it is already past, ask for a new date or time.

</frozen-after-approval>

## Implementation Notes

- Reuse `ReminderService` and the reply handler's existing review and commit path. Resolve concise clock-only follow-ups locally and persist a structured reference scoped to the private conversation and instance. Existing explicit reminder tools stay available through their current route.
- Store only the reminder identifier and, for a confirmation prompt, the original and proposed times. Consume the reference on the next admitted private turn and restore it if review temporarily fails. After a successful reply, persist the new reference so it survives ordinary process restarts.
- A post-send crash can lose the association because platform delivery and SQLite are independent. With one waiting reminder, the next clock-only request asks for confirmation in that case.

## Review Triage Log

- High, patched: ambiguous midday and midnight expressions require clarification instead of writing an unrelated hour.
- Medium, patched: the short change grammar accepts Chinese hour numerals, punctuation, and references such as `刚才那条提醒`.
- Medium, patched: a transient audit service failure preserves the proposal for retry. An audit rewrite that invalidates the proposal uses a deterministic failure reply.
- Low: the platform-send acknowledgment and SQLite context write cannot be atomic. Preserve the acknowledgment-first order and recover through the ordinary candidate confirmation path.

## Verification

- From `backend`, `npm test` passed 111 tests and `..\.venv\Scripts\python -m pytest` passed 6 tests. Both returned exit code 0. Outputs are in `tmp/reminder-follow-up-node.log` and `tmp/reminder-follow-up-pytest.log`.
- The regression test covers the original short request, Chinese wording, multiple pending reminders, confirmation after an intervening topic, a transient audit failure, and updating the same identifier. Live platform accounts were not used.
