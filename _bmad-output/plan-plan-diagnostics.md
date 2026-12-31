---
title: 'Task plan diagnostics'
type: bugfix
ticket: ''
created: '2026-12-31'
status: built
review: quick
review_source: pinned
lenses_ran: [quick]
baseline_revision: '0ba634278f7c789f983322272217fbf4437ba229'
route: oneshot
route_source: auto
risk: medium
context: [AGENTS.md]
---
<frozen-after-approval>

## Intent

Diagnose task plan references rejections in existing task.plan rejected metadata with bounded stable rule codes and zero-based field indices covering malformed, duplicate, unmatched user, dependency, unknown and unused missing. Distinguish bindings failures where feasible. Preserve reason, decisions, visibility and privacy, no raw identifiers, arguments, text or bodies. Reuse trace path. Test persisted diagnostics and redaction. Keep changes local to validation and rejection reporting. Sibling branch will omit unmatched explanatory user refs before validation, keep tests compatible where feasible.

</frozen-after-approval>

## Implementation Notes

Localized validation change with existing review and trace consumers. Host runs backend pytest via delegate.py.

Added bounded diagnostic metadata to validation, trace ingestion and administrator detail.
## Review Triage Log
- Visibility: intentional full-admin extension for troubleshooting. Existing demo and chat access remain restricted, covered by temporary-access tests.
- Medium: invalid result/missing identifiers now distinguish malformed references from absent dependencies.
- Low: impossible argument offsets now excluded using the minimum encoded size of preceding bindings.
