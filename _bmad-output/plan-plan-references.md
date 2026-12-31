---
title: 'Task plan references'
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

Allow paraphrased explanatory user inputs in task plans. Drop only well-formed unmatched user explanations before use, so no false quote or continuation evidence survives. Keep exact quotes, schema, duplicates, result dependencies, missing coverage, execution bindings, authorization and existing semantic reviews intact. No keyword inference. Prefer a separate normalization helper before validInputs to minimize conflicts with sibling diagnostics work. Test paraphrase success, no forged provenance and strict execution failure.

</frozen-after-approval>

## Implementation Notes

Localized validation change with existing review and trace consumers. Host runs backend pytest via delegate.py.

Normalized optional references before plan consumers. Tested preview and execution paths.
## Review Triage Log
Medium, deferred: pre-existing memory-context.mjs clipping markers are included in userTextSources. No change to history extraction in this scope.
