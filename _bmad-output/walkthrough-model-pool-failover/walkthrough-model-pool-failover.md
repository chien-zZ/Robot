# Walkthrough: Model Pool Failover & Unified OpenAI Adapter

Target: commit `c8eb67d` (`feat(model): add model pool failover and unified OpenAI adapter`)
Plan: [plan-model-pool-failover.md](../plan-model-pool-failover.md)

## Blocks

- [x] **Block 1: Intent** *(done)*
- [x] **Block 2: Broad strokes** *(done · docs updated)*
- [ ] **Block 3: Turn-start failover, pinning & cooldown** *(current · in-progress)*
- [ ] **Block 4: Unified OpenAI adapter, streaming & cross-protocol local `tool_calls`** *(unvisited)*
- [ ] **Block 5: Tolerant review/preference parsing & trace redaction** *(unvisited)*
- [ ] **Block 6: Decoupled pool persistence, key security & admin UI** *(unvisited)*
- [ ] **Block 7: Periphery (tests, CSS registration, artifacts)** *(unvisited)*

---

## Block 1: Intent

*Source: verbatim `## Intent` from [plan-model-pool-failover.md](../plan-model-pool-failover.md).*

**Problem:** Robot currently stores and calls a single LLM endpoint, hardcodes `/responses` + `web_search` to `api.nbility.ai`, and assumes a narrow response/SSE shape; any upstream outage breaks replies and switching providers breaks local tools, streaming, or JSON/verdict parsing.

**Approach:** Add a prioritized OpenAI-compatible model pool with turn-start connectivity failover (Scheme 1: first real model call selects and pins one candidate for the whole turn with in-memory cooldown), a unified response/streaming/`tool_calls` adapter (`chat` + `responses`), and decoupled admin console pool management (save validates without probing; test probes a single candidate).

**Success signal:** Primary upstream failure triggers automatic failover to the next healthy candidate across chat, streaming, and local `tool_calls`, while post-connect failures stay on the pinned model and follow existing business fallbacks; all backend and frontend tests plus real-browser UI review pass.

---

## Block 2: Broad strokes

Open these five entry points in order to grasp the full mechanism end-to-end:

1. [backend/reply.mjs:410](../../backend/reply.mjs#L410) — `responder()` normalizes the pool, creates a per-turn `modelSession`, and delegates every phase (`preference`, `knowledge_answer`, `answer`, `audit`, `rewrite`) through `createPoolClient()`.
2. [backend/model-pool.mjs:219](../../backend/model-pool.mjs#L219) — `executeWithPool()` runs turn-start priority failover with monotonic TTFT timeout and in-memory cooldown, then pins the first connected candidate for the remainder of the turn.
3. [backend/model-adapter.mjs:175](../../backend/model-adapter.mjs#L175) — Unified `chat`/`responses` parser and SSE filter ([attachUpstreamStream](../../backend/model-adapter.mjs#L423)) that normalize `content` arrays, `<think>` blocks, `200 { error }` payloads, and streamed `tool_calls`.
4. [backend/console-store.mjs:262](../../backend/console-store.mjs#L262) — `ConsoleStore.configure()` decouples pool save (schema/key validation + cooldown reset, no probe) from single-candidate `testCandidate()`.
5. [frontend/src/model.js:380](../../frontend/src/model.js#L380) — Admin `#model` page rendering prioritized candidate cards with inline per-candidate testing and decoupled save.

---

## Block 3: Turn-start failover, pinning & cooldown

A single per-turn `modelSession` is created once per incoming message and shared across all phases of that turn. On the first model call, `executeWithPool()` walks enabled candidates in priority order (skipping cooled-down candidates, or trying the earliest-expiring one if all are cooled down), wraps each attempt in an isolated TTFT/attempt timeout, and switches only on pre-connect upstream connectivity/availability errors; once connected, the candidate is pinned and later mid-turn failures never switch models.

- [backend/model-pool.mjs:38](../../backend/model-pool.mjs#L38) — `normalizePool()` converts legacy single-model settings or explicit `pool[]` into normalized candidates.
- [backend/model-pool.mjs:85](../../backend/model-pool.mjs#L85) — `createCooldownStore()` tracks `60s` default, `Retry-After` `429`, and `300s` `401/403` cooldowns; `orderCandidates()` ([L139](../../backend/model-pool.mjs#L139)) falls back to earliest-expiring when all are cooled down.
- [backend/model-pool.mjs:156](../../backend/model-pool.mjs#L156) — `classifyFailoverError()` & `runAttempt()` ([L181](../../backend/model-pool.mjs#L181)) enforce failover boundaries and per-attempt timers.
- [backend/reply.mjs:193](../../backend/reply.mjs#L193) — `respond()` creates `modelSession = createModelSession()` once and threads it into `complete` and `answerOptions`, keeping preference-first connectivity errors inside the service-fallback path.
- [backend/reply.mjs:307](../../backend/reply.mjs#L307) — `createPoolClient()` deducts logical `modelBudget` once per logical call (not per failover hop) and pins on non-failover HTTP or stream connect.

---

## Block 4: Unified OpenAI adapter, streaming & cross-protocol local `tool_calls`

Retry happens before protocol adaptation so switching from a `responses` candidate to a `chat` backup rebuilds the request, tool schema, and stream parser cleanly. Both protocols produce a single `{ text, toolCalls, finishReason, refused }` contract, enabling `runWebAgent()` to execute local tools (`get_current_time`, `read_url`, `reminders`, `calculator`) identically on `chat` candidates while degrading upstream `web_search` when unsupported.

- [backend/model-adapter.mjs:95](../../backend/model-adapter.mjs#L95) — `upstreamErrorPayload()` turns HTTP `200 { error }` into a failover-eligible `UpstreamFailoverError`.
- [backend/model-adapter.mjs:111](../../backend/model-adapter.mjs#L111) — `toChatTools()`, `buildChatRequest()`, `buildResponsesRequest()`, `parseChatResponse()` ([L175](../../backend/model-adapter.mjs#L175)), `parseResponsesResponse()` ([L197](../../backend/model-adapter.mjs#L197)).
- [backend/model-adapter.mjs:236](../../backend/model-adapter.mjs#L236) — `createThinkFilter()` strips `<think>...</think>` and buffered prefix before stray `</think>` in streaming chunks; `attachUpstreamStream()` ([L423](../../backend/model-adapter.mjs#L423)) enforces a monotonic `ttftDeadline` across keep-alive frames, accumulates streamed `delta.tool_calls` by `index`, and allows relaxed EOF on `finish_reason: 'length' | 'stop' | 'tool_calls'`.
- [backend/web-stream.mjs:1](../../backend/web-stream.mjs#L1) — Thin compatibility wrapper delegating to `attachUpstreamStream()`.
- [backend/web-answer.mjs:215](../../backend/web-answer.mjs#L215) — `buildNextBody()` serializes normalized `tool_calls` + `role: 'tool'` for `chat` and `function_call_output` for `responses`; `firstWebResponse()` ([L479](../../backend/web-answer.mjs#L479)) runs adapter-inside-retry; `degradeResponsesRoute()` ([L377](../../backend/web-answer.mjs#L377)) preserves refusal blocking on `/chat/completions` fallback.

---

## Block 5: Tolerant review/preference parsing & trace redaction

Switching providers increases formatting variance in internal JSON/verdict prompts, so review and preference callers strip `<think>`, code fences, and outer punctuation before applying strict schema checks — while keeping format failures strictly on the pinned model (business fallback, no failover). Trace logging redacts all pool secrets and records which candidate answered and why failover happened.

- [backend/model-adapter.mjs:79](../../backend/model-adapter.mjs#L79) — `extractJson()` & `extractVerdict()` ([L89](../../backend/model-adapter.mjs#L89)).
- [backend/reply-review.mjs:15](../../backend/reply-review.mjs#L15) & [backend/search-review.mjs:27](../../backend/search-review.mjs#L27) — Use `extractVerdict()` / `extractJson()` before strict verdict/schema validation.
- [backend/preferences.mjs:53](../../backend/preferences.mjs#L53) — Wraps only `extractJson(raw)` in `catch { return clarify; }` so upstream connectivity errors propagate to turn-level service fallback.
- [backend/agent-trace.mjs:198](../../backend/agent-trace.mjs#L198) & [backend/trace-query.mjs:83](../../backend/trace-query.mjs#L83) — `registerTraceSecrets()`, `modelPost()` multi-secret redaction, and whitelisted `candidateId`, `fromCandidateId`, `protocol`, `reason` metadata.

---

## Block 6: Decoupled pool persistence, key security & admin UI

Pool candidates are persisted inside `console_model.settings.pool[]` with per-candidate AES-256-GCM encryption keyed by stable `id`, preserving the security rule that changing a candidate's `base` URL without supplying a new `apiKey` fails with `422`. Saving validates schema/security and clears in-memory cooldowns without live probing (so admins can recover during an outage), while per-candidate Test probes strictly against that candidate's configured protocol and draft `systemPrompt`.

- [backend/console-store.mjs:48](../../backend/console-store.mjs#L48) — `validateCandidate()` enforces URL, timeout (`3000–120000ms`), duplicate `id`, and base-change key re-entry; `publicModel()` ([L190](../../backend/console-store.mjs#L190)) strips every `secret` to `hasKey`.
- [backend/console-store.mjs:212](../../backend/console-store.mjs#L212) — `testCandidate()` probes a single candidate with draft `systemPrompt` and strict protocol (no silent `/responses` -> `/chat/completions` fallback in [backend/reply.mjs:373](../../backend/reply.mjs#L373)); `configure()` ([L262](../../backend/console-store.mjs#L262)) persists pool and calls `resetPoolCooldown()`.
- [backend/console-api.mjs:68](../../backend/console-api.mjs#L68) — Raises JSON body limit to `64000` bytes for `/api/model/*` routes.
- [frontend/src/model.js:192](../../frontend/src/model.js#L192) — `renderCandidateCard()`, in-place `syncCardStatus()` ([L230](../../frontend/src/model.js#L230)) preserving focus/edits in other cards during async tests, `form.noValidate = true`, `step = '1'`, and decoupled `submitPoolSave()` ([L352](../../frontend/src/model.js#L352)).
- [frontend/src/model.css:1](../../frontend/src/model.css#L1) — Dedicated pool styling reusing design tokens, keeping `views.css` untouched.

---

## Block 7: Periphery (tests, CSS registration, artifacts)

- [backend/tests/model-pool.test.mjs](../../backend/tests/model-pool.test.mjs) — 14 unit/integration tests covering every I/O matrix scenario plus review regression cases (keep-alive TTFT, stray `</think>`, strict protocol test, preference-first all-down).
- [backend/tests/console.test.mjs](../../backend/tests/console.test.mjs), [backend/tests/web-answer.test.mjs](../../backend/tests/web-answer.test.mjs), [backend/tests/agent-trace.test.mjs](../../backend/tests/agent-trace.test.mjs) — Updated legacy assertions for decoupled save and cross-protocol `chat` local tools.
- [frontend/src/app.css](../../frontend/src/app.css) — Registers `@import './model.css';`.
- [frontend/tests/console.test.mjs](../../frontend/tests/console.test.mjs) — JSDOM tests for pool add/reorder/protocol-link/401/in-place test updates.
- [handoff.md](../../handoff.md) & [plan-model-pool-failover.md](../plan-model-pool-failover.md) — Delivery records and build plan (`status: built`).


