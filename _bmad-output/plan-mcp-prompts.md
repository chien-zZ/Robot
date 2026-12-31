---
title: MCP prompt precision and cross-service coverage
type: feature
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '5a1b8369cd7d2d2db4c7501e8eef85772436cc5a'
route: oneshot
route_source: auto
risk: medium
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: [AGENTS.md, README.md, docs/local-console.md]
---
<frozen-after-approval>

## Intent

Keep service summaries concise (50–100 Chinese characters as a target), avoid duplication and capability expansion. Prefer the smallest sufficient tool set without skipping independent goals or chained lookups. Preserve all permissions and safety checks. Compare prior and revised prompts on the same model with synthetic records, including multi-service tasks.

</frozen-after-approval>

## Implementation Notes

Continue the uncommitted feature/mcp-responsibilities worktree. Isolate this delta via the delegation snapshot. Reuse the existing generation and service-directory prompts and model request tests. No new routing or runtime controls.

## Verification

Run backend pytest including Node tests, quality checks, and compare exact choices, required service coverage, redundant calls and multi-step execution using a live generation model and simulated read-only tools.

## Paired live evaluation

The configured deepseek-flash Responses candidate was pinned without web search. Synthetic read-only services use 0/1 for customer detail/history, 2/3 for repairs, 4/5 for shipments, 6/7 for expenses. Each service also exposes one held domain-specific description for generation only. Prior eight generated texts from the previous experiment were reused verbatim. New output lengths were 56–80 characters (mean 64.625 vs 122). The two changes are evaluated jointly. No business calls or private records. This is a small single-pass comparison, not a production accuracy estimate.

Single questions use the same 16 tasks per layout. Only exact singleton first-response selections count. A = explicit service names, B = aliases and generic tools, C = aliases and domain descriptions. Other denotes a non-fixture tool. A pair shares opaque names and ordering.

|Layout|Expected sequence|Old choices|New choices|
|---|---|---|---|
|A|0 2 4 6 1 3 5 7 0 2 4 6 1 3 5 7|0 2 4 6 1 3 5 7 0 2 4 6 1 3+2 4 7+6|0 2 4 6 1 3 5 7 0 2 4 6 1 2+3 4+5 7|
|B|0 2 4 6 1 3 5 7 0 2 4 6 1 3 5 7|0 2 4 6 1 3 5 7 0 2 4 6 1 3+2 4 6+7|0 2 4 6 1 3 5 7 0 2 4 6 1 other+2+3 4+5 7|
|C|0 2 4 6 1 3 5 7 0 2 4 6 1 3 5 7|0 2 4 6 1 3 5 7 0 2 4 6 1 2+3 4+5 7+6|0 2 4 6 1 3 5 7 0 2 4 6 1 3+2 4+5 7|

Complex cases use actual model continuations, synthetic data, schema validation and identifier checks. The earlier prompt and tool descriptions were restored on the wire for controls. Success requires all expected reads with correct IDs and the requested facts in the response. Invalid proposals cannot count as reads. The strict selection metric also disallows extra or repeated proposals. The first sixteen cases informed tuning. The last eight use unseen wording and identifiers. Codes separated by / denote model rounds. A dash denotes no tool.

|Case|Required|Old proposed|New proposed|Old complete|New complete|
|---|---|---|---|---|---|
|T1|02|0+2/-|0+2/-|false|true|
|T2|46|4+6/4+6/5+7/2+0/-|4+6/-|false|true|
|T3|13|1+3/-|1+3/-|true|true|
|T4|50|5+0/-|5+0/-|true|true|
|T5|72|7+2/-|7+2/-|true|true|
|T6|046|0+4+6/-|0+4+6/-|true|true|
|T7|357|3+5+7/-|3+5+7/-|true|true|
|T8|0246|0+2+4+6/-|0+2+4+6/-|true|true|
|T9|02|0/0+1/2+4+6/-|0/2/-|false|true|
|T10|24|2/4/-|2/4/-|true|true|
|T11|47|4/6+7/-|4/6+7/-|true|true|
|T12|024|0/0+2/0/0+1/0/0|0/2/4/-|false|true|
|T13|013|0+1/1+0/2+3/-|0+1/2+3/-|true|true|
|T14|2345|2+3/4+5/-|2+3/4+5/-|true|true|
|T15|6745|6+7+4+5/-|6+7+4+5/-|true|true|
|T16|063|0+6/3/-|0+6/3/-|true|true|
|H1|20|3+2+0/2+0/2/2/3/-|2+0/-|false|true|
|H2|57|other/5+7/-|5+7/-|true|true|
|H3|126|1+other+6|1+2+6/-|false|true|
|H4|4073|4+0+1+3/-|4+0+7+3/-|false|true|
|H5|03|0/2+3/-|0/2+3/-|true|true|
|H6|25|2/4/6/-|2/4/5/-|false|true|
|H7|46|4+6/4+6/4/-|4+6/4/-|false|false|
|H8|025|0/2/5/-|other+0/2/5/-|true|true|

H7 failed in both conditions. The revised model used the shipment ID for the expense query before receiving its linked expense ID, then sent the expense ID back to logistics. Additional tools were sometimes requested for history-only tasks. No deterministic cap or automatic argument rewriting was added.

Independent single-task set (12 alias cases with new IDs). Expected 0 2 4 6 1 3 5 7 1 3 5 7. Old choices 0 2 4 6 0+1 3 4 6+7 1+0 3+2 5 7+6. New choices 0 2+3 4 6 0+1 3 4 7 1 3 5 7+6. Both included the target in 11/12. Exact singleton choices rose from 6/12 to 8/12 with one regression. This set and H1–H8 were excluded from prompt tuning.

## Review Triage Log

- Medium, patched. Preserve names when normalized descriptions collide, including punctuation, whitespace and case. Both protocols covered.
- Medium, patched. Skip serialized argument hints longer than 256 characters. Original schemas remain intact. Compared 48 representative requests with the live-tested revision, identical output.
- Medium, residual model error. H7 failed under both prompts despite explicit prerequisites. No service-specific identifier inference added. This evaluation does not guarantee correctness of new chains.
- Medium, residual model variance. H8 and independent single case 2 include extra proposals. Retained these failures in scoring. A hard cap would block necessary multi-service actions.

Final exact scores: single 45/60 to 50/60, multi-service proposal sets 12/24 to 18/24, multi-service completion 15/24 to 23/24. The single-task selection-only test does not verify arguments. A pilot that omitted validation is excluded. No tuning on holdouts. See tmp/delegate/20261231-114940-472371-host-backend.log and tmp/mcp-prompt-combined.patch.
