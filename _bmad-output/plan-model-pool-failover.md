---
title: 'Model Pool Failover & Unified OpenAI-Compatible Response/Tool Adapter'
type: feature
ticket: ''
created: '2026-12-03'
status: built
baseline_revision: '26193d2e9886c1781fa65a2375a90ea7976b744a'
route: full
route_source: auto
risk: high
review: quick
review_source: pinned
lenses_ran:
  - quick
review_loop_iteration: 0
context:
  - AGENTS.md
  - _bmad-output/forge-model-pool-failover/forge-model-pool-failover.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Robot currently stores and calls a single LLM endpoint, hardcodes `/responses` + `web_search` to `api.nbility.ai`, and assumes a narrow response/SSE shape; any upstream outage breaks replies and switching providers breaks local tools, streaming, or JSON/verdict parsing.

**Approach:** Add a prioritized OpenAI-compatible model pool with turn-start connectivity failover (Scheme 1: first real model call selects and pins one candidate for the whole turn with in-memory cooldown), a unified response/streaming/`tool_calls` adapter (`chat` + `responses`), and decoupled admin console pool management (save validates without probing; test probes a single candidate).

**Success signal:** Primary upstream failure triggers automatic failover to the next healthy candidate across chat, streaming, and local `tool_calls`, while post-connect failures stay on the pinned model and follow existing business fallbacks; all backend and frontend tests plus real-browser UI review pass.

## Boundaries & Constraints

**Always:**
- Restrict pool candidates to OpenAI-compatible APIs with explicit per-candidate `protocol` (`'chat' | 'responses'`) and `webSearch` (`boolean`), removing the `api.nbility.ai` origin hardcode.
- Trigger failover ONLY on upstream connectivity/availability failures before normal response output: network error, connect/TTFT timeout, HTTP `408/429/5xx`, `401/403`, HTTP `200` error payload, or malformed/non-SSE upstream envelope.
- Pin the first connected candidate for the entire turn (starting at whichever call runs first: `preference`, `knowledge_answer`, or `answer`); once connected, NEVER switch models mid-turn (mid-stream drop, incomplete content, review failure, invalid audit/preference JSON, `content_filter`/`refusal`, or user abort all use existing business fallbacks).
- Put the failover retry loop BEFORE protocol adaptation so switching between `responses` and `chat` rebuilds the request, tools, and stream parser for the target candidate.
- Support local `tool_calls` (`get_current_time`, `read_url`, `reminders`, `calculator`) on both `responses` and `chat` candidates; degrade `webSearch` cleanly when a candidate has `webSearch: false`.
- Keep `console_model.settings` backward-compatible with legacy single-model rows; encrypt each candidate `secret` independently by stable `id`, reject changing `base` without a new `apiKey`, and never return `secret` from `publicModel()`.
- Decouple save from live probe: `POST /api/model/save` validates schema/security only; `POST /api/model/test` probes one target candidate.
- Follow `AGENTS.md` §3.3 file/function/line limits and §7.1–7.3 frontend visual verification rules.

**Never:**
- Never add native Anthropic/Gemini protocol adapters or external proxy gateways (LiteLLM/OneAPI).
- Never send extra preflight ping calls before turns (Scheme 2) or periodic background health checks (Scheme 3).
- Never emit a Web SSE `reset` event after visible text has streamed, or switch models mid-turn.
- Never use random/weighted load balancing or block pool save on unreachable candidates.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Turn-start failover | Candidate 1 times out (TTFT 15s) or returns 503/429/401; Candidate 2 healthy | Candidate 1 enters memory cooldown; Candidate 2 serves first request and is pinned for rest of turn (`answer` + `review`) | Record `failover` + `candidateId` in trace; no user-facing error |
| All cooled down | Every enabled candidate is in active cooldown | Try candidate with earliest cooldown expiry first, then next | If all fail connectivity, surface standard service fallback |
| Mid-stream drop after text | Web SSE streams partial text from pinned Candidate 1, then socket drops | Do NOT switch to Candidate 2 | Throw stream error; client shows normal failure/retry |
| Post-connect bad audit/refusal | Candidate 1 returns HTTP 200 with invalid audit JSON or `content_filter` | Do NOT switch to Candidate 2 | Tolerant parser tries strip `<think>`/fences; if still invalid, existing fallback (`service`/`policy`) |
| Cross-protocol local tool call | Candidate 1 (`responses`) down -> switches to Candidate 2 (`chat`) on "现在几点？" | Candidate 2 receives Chat `tools[]`, emits `tool_calls` (including streamed chunks), executes `get_current_time`, returns final text via `role: 'tool'` | Tool rejection degrades cleanly via existing `unavailableToolReply` / clock notice |
| OpenAI dialect quirks | Candidate returns `content` array, `reasoning_content` + `<think>...</think>`, `200 { error }`, or SSE ending on `finish_reason: 'length'` without `[DONE]` | `200 { error }` treated as failover error; thinking stripped before user/JSON parse; text extracted cleanly | Never leak `<think>` to Web SSE or chat reply |
| Save while primary is down | Admin reorders pool or adds Candidate 2 while Candidate 1 is unreachable | `POST /api/model/save` validates format & key rules and persists immediately; clears pool cooldown | `POST /api/model/test` on Candidate 1 returns 502 without mutating DB |
| Base URL changed without key | Candidate `id` changes `base` with empty `apiKey` while `secret` exists | Reject with HTTP 422 | Preserve prior stored settings untouched |

</frozen-after-approval>

## Code Map

- `backend/model-adapter.mjs` (new) -- Unified OpenAI-compatible protocol adapter (`chat` & `responses`): request/tool/result serialization, non-stream & SSE parsing (`content` array, `<think>`/`reasoning_content`/`commentary` stripping, streamed `tool_calls` accumulation, `200 { error }` detection, relaxed EOF).
- `backend/model-pool.mjs` (new) -- Pool normalization (legacy single-model -> `pool[]`), priority selection, in-memory cooldown tracker (`60s` / `Retry-After` / `401-403` extended + reset on save), per-attempt TTFT/idle timeout wrapping, and turn-pinned execution helper.
- `backend/reply.mjs` (L15, L103-107, L140-310) -- Create per-turn `modelSession` inside `respond()`, pass through `answer()`/`complete()`, replace `api.nbility.ai` origin check with candidate capabilities, delegate dispatch to `model-pool.mjs` + `model-adapter.mjs`.
- `backend/web-answer.mjs` (L11-21, L106-368) -- Generalize `runWebAgent` / `webAnswer` / `supplementSearch` to consume unified adapter responses and execute local `turnTools` across both `responses` and `chat` protocols; retain existing route degradation and `withSources`.
- `backend/web-stream.mjs` (L1-49) -- Delegate/align SSE parsing with `model-adapter.mjs` so streaming supports `<think>` filtering, `tool_calls` chunks, relaxed EOF, and emits a `hasOutput` flag for pre-TTFT failover safety.
- `backend/reply-review.mjs` (L14-43), `backend/search-review.mjs` (L28-38), `backend/preferences.mjs` (L53-57) -- Shared tolerant JSON / verdict extractor (strip `<think>`, code fences, outer punctuation) before strict schema validation.
- `backend/console-store.mjs` (L6-29, L55-65, L115-163) & `backend/console-api.mjs` (L18, L204-206) -- Extend `console_model.settings` JSONB with `pool[]`, per-candidate `seal`/`unseal` by `id`, `publicModel()` secret stripping, save-without-probe + single-candidate `test`, reset cooldown on save, raise `/api/model/*` body limit if needed.
- `backend/agent-trace.mjs` (L198-239) & `backend/trace-query.mjs` (L79-91) -- Redact all candidate secrets; record `candidateId`, `protocol`, `failover` reason in trace events/metadata.
- `frontend/src/model.js` (L1-95), `frontend/src/model.css` (new, imported by `frontend/src/app.css`) -- Vanilla ESM admin UI for prioritized model pool (add/edit/delete/reorder/toggle, protocol & webSearch controls, optional TTFT timeout, per-candidate test button, decoupled save button, 401/error/empty states). Keep `views.css` under 600 lines.
- `backend/tests/` (`model-pool.test.mjs` new, `web-answer.test.mjs`, `console.test.mjs`, `reply-review.test.mjs`, `agent-trace.test.mjs`) & `frontend/tests/console.test.mjs` -- Unit & integration tests covering the full I/O matrix.

## Tasks & Acceptance

**Execution:**
- [x] `backend/model-adapter.mjs` -- Create unified `chat`/`responses` adapter, streaming `<think>` + `tool_calls` normalizer, `200 { error }` detector, and tolerant JSON/verdict extractors -- Centralizes all OpenAI dialect handling before failover.
- [x] `backend/model-pool.mjs` -- Create pool normalizer, priority selector, in-memory cooldown manager, per-attempt TTFT/idle timeout runner, and turn-pinning session -- Implements Scheme 1 turn-start failover cleanly.
- [x] `backend/web-stream.mjs` & `backend/web-answer.mjs` -- Wire `webAnswer`, `supplementSearch`, `runWebAgent`, and SSE streaming through `model-adapter.mjs` so local `turnTools` work on both `responses` and `chat` candidates -- Ensures backup `chat` models support local tools and streaming safely.
- [x] `backend/reply.mjs`, `backend/reply-review.mjs`, `backend/search-review.mjs`, `backend/preferences.mjs` -- Create per-turn `modelSession` in `respond()`, route `responder()` through `model-pool.mjs`, remove `api.nbility.ai` hardcoding, and apply tolerant verdict/JSON parsing -- Connects turn-start pinning across all reply phases.
- [x] `backend/console-store.mjs`, `backend/console-api.mjs`, `backend/agent-trace.mjs`, `backend/trace-query.mjs` -- Persist/validate `pool[]` with per-candidate encrypted secrets, decouple save from single-candidate test, clear cooldown on save, and trace `candidateId`/`protocol`/failover -- Completes backend persistence, security, and observability.
- [x] `backend/tests/model-pool.test.mjs` & existing backend tests -- Add comprehensive unit/integration tests for every I/O matrix row and update legacy single-model assertions (`console.test.mjs`, `web-answer.test.mjs`) -- Proves backend behavior and compatibility.
- [x] `frontend/src/model.js`, `frontend/src/model.css`, `frontend/src/app.css`, `frontend/tests/console.test.mjs` -- Read `~/.codex/skills/taste/{SKILL.md,component-taste.md}` & `~/.codex/skills/apple-hig-web-design/SKILL.md`, build model-pool UI with decoupled save/per-candidate test, add JSDOM tests, and verify desktop (1280px) & narrow (375px) screenshots in `tmp/` -- Delivers complete, visually verified admin experience.

**Acceptance Criteria:**
- Given a pool where Candidate 1 fails connectivity (timeout/5xx/429/401/200-error) and Candidate 2 is healthy, when a QQ/WeChat/Web turn starts (whether first call is `preference`, `knowledge_answer`, or `answer`), then Candidate 2 is selected and pinned for the entire turn without extra preflight requests, and trace logs record Candidate 2 and the failover cause.
- Given Candidate 1 is pinned after connecting, when mid-stream drop, audit refusal, or malformed audit JSON occurs, then no model switch happens and existing business fallback executes.
- Given a `chat`-protocol backup candidate is selected for a tool query (e.g., time/reminder/URL), when the turn runs, then local `turnTools` execute via Chat `tool_calls` and return a complete answer without leaking `<think>` tags.
- Given Candidate 1 is unreachable, when an admin reorders the pool or adds Candidate 2 and clicks Save in `#model`, then `POST /api/model/save` succeeds without probing, secrets remain encrypted per candidate `id` (changing `base` without `apiKey` returns 422), and per-candidate Test probes only that candidate.

## Implementation Notes

## Plan Change Log

## Review Triage Log

### Pass 1 (`quick`) — verdicts: 5 high, 5 medium, 1 low, 0 false, 0 maybe-false

| # | Location | Verdict | Route | Evidence & Action |
|---|----------|---------|-------|-------------------|
| 1 | `frontend/src/model.js:172,184-187,344-350` | high | patch | Verified: `showMode()` hides `poolSection` without disabling inputs and `<form>` lacks `noValidate`, blocking `fixed` save on invalid hidden fields; `ttftInput.step='1000'` rejects valid integer timeouts (`3000-120000`). Action: patch `form.noValidate = true` (or disable hidden pool inputs) and `ttftInput.step = '1'`. |
| 2 | `frontend/src/model.js:295-324` | medium | patch | Verified: `handlers.test()` calls `renderPool()` (`replaceChildren()`) before/after `await`, wiping active edits in other cards, leaking open `enhanceSelect` listeners, and omitting `ui.fresh()`. Action: patch targeted card status/button DOM update and add `ui.fresh()` guard. |
| 3 | `frontend/src/model.css:178-196` | low | patch | Verified: `views.css:462` `.model [role=status]:not(:empty)` (`0,3,0`) overrides `.pool-card-status:not(:empty)` (`0,2,0`), adding unwanted top margin. Action: raise selector specificity in `model.css` (`.model .pool-card-status[role=status]:not(:empty)`). |
| 4 | `backend/model-adapter.mjs:382-395,432-435`, `backend/reply.mjs:310-316`, `backend/model-pool.mjs:198-203` | high | patch | Verified: `onFirstByte` clears `runAttempt` TTFT timer on raw SSE bytes (including `: keep-alive` comments) and each loop iteration resets `ttftTimeoutMs`, allowing keep-alive proxies to stall until 150s instead of failing over. Action: enforce monotonic `ttftDeadline` until `state.connected` and clear outer TTFT on `onConnected`. |
| 5 | `backend/model-adapter.mjs:255-260` | medium | patch | Verified: `createThinkFilter` emits buffered text before a stray `</think>`, conflicting with `stripThinking` and leaking implicit leading thinking. Action: discard buffered prefix up to and including stray `</think>`. |
| 6 | `backend/web-answer.mjs:453-457` | high | patch | Verified: `degradeResponsesRoute` `/chat/completions` fallback returns text without checking `chat.parsed.refused`, allowing refused content through unblocked. Action: check `chat.parsed.refused` to call `options.turn?.block?.()` and throw. |
| 7 | `backend/web-answer.mjs:217-230` | medium | patch | Verified: `buildNextBody` sends `state.lastRawMessage.tool_calls` verbatim instead of normalized `calls`, breaking `tool_call_id`/string `arguments` alignment for providers omitting `id` or returning object `arguments`. Action: always serialize normalized `calls`. |
| 8 | `backend/console-store.mjs:213,242-249`, `backend/reply.mjs:371-381` | high | patch | Verified: `testCandidate()` drops validated `systemPrompt` into `{}` and `runPlainCompletion` silently falls back `/responses` 404/405 to `/chat/completions`, reporting false `ok: true` for misconfigured `protocol: 'responses'`. Action: pass validated `systemPrompt` into test responder and disable silent protocol fallback when `purpose === 'connection_test'`. |
| 9 | `backend/preferences.mjs:56-59`, `backend/reply.mjs:212-235` | high | patch | Verified: `preferenceIntent()` catches upstream connectivity errors from `classify()` and returns `clarify`, causing `respond()` to treat it as an answer and run a second sweep on dead candidates instead of service fallback. Action: only catch JSON extraction errors in `preferenceIntent()`; let upstream transport/failover errors propagate to `respond()`'s service fallback (preserving unit tests for malformed JSON). |
| 10 | `frontend/src/model.js:29-47` | medium | patch | Verified: client duplicates `https://api.nbility.ai` origin inference already handled by `ConsoleStore.publicModel()`, violating plan boundary and `AGENTS.md §2.1`. Action: remove `api.nbility.ai` origin check from `frontend/src/model.js`. |
| 11 | `frontend/src/model.js`, `backend/web-answer.mjs`, `backend/model-adapter.mjs`, `backend/reply.mjs`, `backend/tests/model-pool.test.mjs` | medium | patch | Verified: 4 functions exceed `AGENTS.md §3.3` 80-line limit (`model()` 157L, `runWebAgent()` 94L, `attachUpstreamStream()` 83L, `respond()` 84L) and 3 lines in `backend/tests/model-pool.test.mjs` exceed 160 chars (L157, L268, L296). Action: extract small helpers to bring all 4 functions ≤ 80 lines and wrap those 3 lines ≤ 160 chars. |

## Design Notes

- **Adapter-inside-retry**: `executeWithPool(pool, session, runCandidate)` picks ordered healthy candidates and invokes `runCandidate(candidate, attemptSignal)`. Because `runCandidate` builds the `chat` or `responses` payload via `model-adapter.mjs`, failover naturally crosses protocols without leaking `/responses` fields to `/chat/completions`.
- **Legacy single-model compatibility**: When `settings.pool` is absent, `normalizePool(settings)` synthesizes `[{ id: 'primary', label: '主模型', base, model, secret, protocol: origin === 'https://api.nbility.ai' ? 'responses' : 'chat', webSearch: origin === 'https://api.nbility.ai', enabled: true }]`. Saving via the new UI persists `pool[]` and mirrors the first enabled candidate into top-level `base`/`model` (never duplicating plaintext keys) only where legacy readers expect display fields, or reads strictly via `normalizePool`.
- **Budget fairness**: `modelBudget()` counts logical model calls; pre-connect failover attempts within the first logical call are bounded by `pool.length` (capped at e.g. 5 attempts) rather than consuming the turn's logical generation budget.
- **Tolerant extraction vs strict validation**: Strip `<think>...</think>` and markdown code fences before `JSON.parse`, then run existing strict schema checks (`parseVerdict`, `preferenceIntent`).

## Verification

**Commands:**
- `cd backend && npm test` -- expected: all node tests pass, exit code 0
- `cd backend && ..\.venv\Scripts\python -m pytest` -- expected: all pytest suites pass, exit code 0
- `cd frontend && npm run build && npm test` -- expected: build succeeds and all frontend tests pass, exit code 0

**Manual checks (if no CLI):**
- Render `#model` in real browser (`ego-browser`) at desktop (`1280px`) and narrow (`375px`) viewports covering populated pool, empty/add candidate, test error, save success, and 401 state; save screenshots to `tmp/` and visually inspect against `AGENTS.md` §7.3's 4 checks.


## Code Review

### 2026-12-03

**Code review complete.** 0 `decision-needed`, 15 `patch`, 0 `defer`, 3 rejected.

- [x] [Review][Patch] F1 (high): SSE `markConnected()` pins prematurely on role-only/reasoning/commentary frames before visible content, tool_calls, refusal, or completion (`state.hasOutput` unused) [backend/model-adapter.mjs:345]
- [x] [Review][Patch] F2 (high): Unpinned non-streaming calls arm 15s `ttftTimeoutMs` instead of 45s `nonStreamTimeoutMs`, prematurely aborting healthy slower non-streaming requests [backend/model-pool.mjs:198]
- [x] [Review][Patch] F3 (high): `fenceWrap` regex consumes single-line fenced verdicts like ```` ```ALLOW``` ```` as language tag, causing valid audit verdicts to fail [backend/model-adapter.mjs:8]
- [x] [Review][Patch] F4 (high): `upstreamErrorPayload` misses Responses `{ status: 'failed', output: [], error: null }` and `handleResponsesEvent` omits `item.response?.error?.message` [backend/model-adapter.mjs:105]
- [x] [Review][Patch] F5 (high): Throwing on failover HTTP statuses or non-SSE 200 without cancelling `response.body` leaks undici keep-alive connections [backend/reply.mjs:331]
- [x] [Review][Patch] F6 (high): Unpinned `supplementSearch` returns `{ skip: true }` inside `client.select`, pinning a non-search candidate and skipping eligible `responses+webSearch` candidates [backend/web-answer.mjs:516]
- [x] [Review][Patch] F7 (medium): SSE EOF drops trailing frame lacking blank line; null `response.body` / `data: null` / non-array `content` / null `tool_calls` entries throw raw `TypeError`; `readWithIdleTimeout` timer lacks `.unref()` [backend/model-adapter.mjs:381]
- [x] [Review][Patch] F8 (medium): `ModelBudgetExceeded` check via `error.name` is dead code; pinned mid-turn connectivity failures skip `cooldown.markFailure`; overly broad `error instanceof TypeError` classifies internal bugs as `network_error` [backend/model-pool.mjs:159]
- [x] [Review][Patch] F9 (medium): `runPlainCompletion` calls `client.postPinned` inside `client.select` on `/responses` -> `/chat/completions` fallback, double-counting budget and nesting timers [backend/reply.mjs:384]
- [x] [Review][Patch] F10 (medium): Legacy `api.nbility.ai` with explicit `protocol: 'chat'` and omitted `webSearch` sets `webSearch: true` [backend/model-pool.mjs:51]
- [x] [Review][Patch] F11 (medium): `console-store.mjs` accepts single-element array in `ttftTimeoutMs`, allows `\r/\n/\0` in `apiKey`, compares unnormalized `prev.base`, and matches disabled `pool[0]` on legacy fallback [backend/console-store.mjs:72]
- [x] [Review][Patch] F12 (medium): Frontend in-flight `test` finishing after `submitPoolSave` can overwrite new card status; non-finite `ttftTimeoutMs` serializes as `null`; `.pool-card[data-enabled=false]` opacity traps `.select-popover` [frontend/src/model.js:99]
- [x] [Review][Patch] F13 (medium): `trace-query.mjs` omits `attempts` from metadata allowlist; `frontend/src/traces.js` lacks Chinese labels for `attempt_failed` and `switched` [backend/trace-query.mjs:83]
- [x] [Review][Patch] F14 (medium): Fill 11 verified test coverage gaps (64 KB HTTP POST limit, actual trace secret echo redaction, `degradeChatRoute`, `runPlainCompletion` fallback, disabled candidates & 422 pool validation, `webSearch: false` & `supplementSearch` gating, `parentSignal.aborted` isolation, `testCandidate` cooldown isolation, `non_sse`/`invalid_json` failover, `search-review.mjs` fenced JSON, frontend delete & `responses`->`chat` reset) [backend/tests/model-pool.test.mjs:1]
- [x] [Review][Patch] F15 (low): Preserve `reasoning_content` and round-scoped synthetic `call_${round}_${index}` in `buildNextBody`; clean unused `unavailableToolReply`/`chatText` exports if unreferenced [backend/web-answer.mjs:215]

**Rejected**
- Multi-chunk implicit `</think>` full-stream buffering (`backend/model-adapter.mjs:236`) — low / rejected: suppressing arbitrary chunks before seeing a later `</think>` requires buffering the entire stream and breaks real-time streaming.
- Single-endpoint `backend/knowledge/src/myproject_kb` (`intent-alignment` Reading 4) — false / out of scope: Robot's reply runtime only calls `/v1/evidence` retrieval and runs LLM generation in Node.
- Legacy `api.nbility.ai` default heuristic (`intent-alignment` Reading 5) — false / out of scope: explicitly preserved by `plan-model-pool-failover.md` Design Notes for backward-compatible hydration of legacy rows.
