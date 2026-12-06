---
idea: "Automatically switch to a fallback model from a candidate pool when the upstream model is unreachable, and unify response and tool-call formats across models"
goal: "Refine the model pool, automatic failover and unified response format in d:\\Robot into a plan ready for implementation"
status: hardened
---

## Locked
- **Protocol boundary**: pool candidates are limited to OpenAI-compatible protocols (each candidate declares `protocol: 'chat' | 'responses'` and `webSearch: boolean`). Remove the hard-coded `api.nbility.ai` domain.
- **Failover boundary (core invariant)**: automatic switching handles **upstream connectivity/availability failures only** (network errors, connect or first-token timeout, HTTP `408/429/5xx`, `401/403`, upstream error JSON wrapped in a 200, unexpected malformed packets). **Once a response has started**, mid-stream disconnects, incomplete content, failed review, non-conforming review/preference format, safety blocks (`content_filter`/`refusal`) and user cancellation **never switch**; they use the existing business fallback.
- **Select at start, lock for the turn (option 1)**: no extra pre-flight probe, no mid-turn switching. Selection hooks into the **single entry point of each turn's first model call** (`preference` / `knowledge_answer` / `answer`) and probes candidates in priority order (Priority Failover) with the first real request. After the first successful connection, that candidate is locked for the whole turn (streaming follow-ups, tool-result summaries, review, rewrite).
- **Timeouts and in-memory cooldown**: keep the `150s` per-turn total timeout. Each candidate attempt gets its own first-token timeout (default about `15s`, overridable per candidate for slow reasoning models) and per-attempt total timeout (non-streaming `45s` / streaming idle `20s`). Short in-memory cooldown: about `60s` after consecutive failures; `429` follows `Retry-After`; `401/403` cool down longer and are cleared when the config is saved again. When every candidate is cooling down, the one expiring first is let through to avoid deadlock.
- **Unified response and `tool_calls` adapter (e.g. `model-adapter.mjs`)**:
  - The retry boundary sits *before* protocol adaptation; each switch rebuilds the request for the target candidate's protocol.
  - Upward it exposes one contract `{ text, toolCalls, finishReason, refused }` and one set of streaming events.
  - It hides the differences between `/chat/completions` and `/responses` in text segments (string/array), reasoning stripping (`reasoning_content`/`reasoning`/`commentary`/`<think>`), stream termination (`stop`/`length`/`[DONE]`), and **local `tool_calls` definition, streamed assembly and results**, so fallback models fully support local tools such as current time, URL reading and reminders.
  - Review/preference parsing extracts tolerantly (strip `<think>`, code fences, tolerate punctuation); anything still non-conforming uses the business fallback.
  - Fallback models without web search keep the existing degradation notice.
- **Persistence, security and admin console**: keep storing `pool[]` in the `console_model.settings` JSONB (each item has a stable `id`, `label`, `base`, `model`, separately encrypted `secret`, `protocol`, `webSearch`, `enabled`, optional timeouts), and read the old single-model shape compatibly. Per candidate `id`, changing `base` requires re-entering `apiKey`. `publicModel()` strips `secret` from every item and returns only `hasKey`. **Saving the pool validates format and security only**; connectivity testing is a separate per-model test button. `agent-trace.mjs` records the candidate actually used (`candidateId`), its `protocol` and the switch reason.

## Rejected
- Native multi-vendor protocol adapters (Anthropic/Gemini native, etc.): too much adaptation surface, high maintenance and debugging cost.
- An external proxy gateway (LiteLLM/OneAPI): breaks the project's self-contained deployment and adds an operational component.
- Sending a `reset` event to re-render after web streaming has already shown text: requires changing the streaming protocol on both ends and makes the screen jump.
- Switching models on business content or review format failures: conflates upstream connectivity with business-quality fallback.
- Mid-turn switching (in the second tool-call round, review or rewrite): too complex for the benefit.
- Scheduled background health checks (option 3): for a low-traffic personal project, continuous probing wastes API quota.
- An extra lightweight probe before every answer (option 2): adds latency and RPM/cost to the 95%+ of normal requests, and gives false positives when the probe differs from real long-context or tool requests.
- Random/weighted load balancing: makes cost and behavior unpredictable.
- Requiring a full-pool connectivity test when saving: if the primary model is down, it locks the admin out of adding a fallback or reordering.

## Weak points
- Some OpenAI-compatible relays use non-standard dialects for streamed `tool_calls` chunks on `/chat/completions` (concatenating `arguments` by `index`) and for `tool_call_id` validation; the adapter needs focused unit tests here.
- With option 1, the first message after the primary model becomes a silent "black hole" still waits one first-token timeout (about `15s`) before switching; later messages skip it through the in-memory cooldown.
- If the pool mixes in slow reasoning models, the default `15s` first-token timeout may switch by mistake; per-candidate timeouts are needed to tune this.
