# AGENTS.md — AI development rules (`回声`)

> `回声` (`Robot`): Web chat and WeChat only (§B0).
>
> **Enforcement tags** (required for MUST rules): `S` static check · `T` test · `A` prior human approval · `R` post-hoc audit.

## §0 Meta rules (do not delete)

- 0.0 Use GPT-6.3 Astra for Codex and §7.6 for frontend. Host MUST run codex-fingerprint once per delegation/resume. Require exit 0 and exact final line `FINGERPRINT_GATE=PASS`. Child checks this launch's result only. No retries, reuse or self-attestation. Stop on failure. Recheck after model changes. CLI similarity cannot prove chat or Gemini identity. [enforce: S+T]

- 0.1 **Read-only by default**: analysis, review, diagnosis and explanation requests MUST NOT modify any file.
- 0.2 **No enforcement, no rule**: a requirement that fits none of S/T/A/R MUST NOT be added here.
- 0.3 **Enforcement budget**: `S+T` MUST be ≥ 45% and `A+R` ≤ 55% of the tagged rules in §1–§7.
- 0.4 **Three properties**: every output MUST be traceable, verifiable and reversible; missing one blocks delivery.
- 0.5 **Nearest wins**: a subdirectory AGENTS.md takes precedence and may only be stricter, never looser.
- 0.6 **No promotion**: one-off requests, temporary workarounds, environment values and credentials MUST NOT become persistent rules.

[enforce: S `python scripts/check_agents.py` counts 0.2 / 0.3 / 6.1 / 6.2]

## §1 Authorization

- 1.1 Classify each change: `L0` read-only, `L1` local and reversible, `L2` shared state, `L3` irreversible. Outside the workspace → `L2/L3`; not discardable with one command, or others depend on it → `L2`; else `L1`. [enforce: A]
- 1.2 `L2/L3` MUST have explicit approval covering operation + target + impact. Approval holds for the same target; ask again only when the target or impact changes materially. [enforce: A]
- 1.3 Each controlled operation in §B2 (P10) MUST be approved individually. [enforce: A]
- 1.4 Before an irreversible operation, MUST state scope, order, idempotency, backup, recovery steps and impact; MUST NOT delete or move an unverified path. [enforce: A+R]
- 1.5 MUST keep others' uncommitted work: no reset / stash / commit / push / branch switch / unrelated cleanup. `git status --porcelain` before and after delivery may show only paths declared this round. [enforce: S+R]

## §2 Facts

- 2.1 Every mutable fact MUST have one source of truth (§B1); derived artifacts MUST NOT write back; clients MUST NOT keep a second truth or hard-code configurable data. MUST NOT infer permission, ownership or visibility from names, labels or paths. [enforce: R]
- 2.2 For any shared contract change (API shape, permission codes, events, enums, auth), MUST verify every §B3 consumer. [enforce: T]

## §3 Changes

- 3.1 MUST read target files, rules and working-tree state first. Code shows behavior, not intent. For every development request, MUST use `bmad-forge-idea` to discuss the requirement with the user, then use `bmad-build` to implement the agreed scope under §7.4–7.7. [enforce: R]
- 3.2 Before adding code, MUST search for an existing implementation of the same responsibility and state the reuse decision; MUST NOT create a second one or a second source tree. [enforce: R]
- 3.3 MUST meet P01–P04. P09 exceptions may only shrink. Never hand-edit the baseline. `scripts/check_quality.py` checks all except JS function length and delivery size. [enforce: S+R]
- 3.4 MUST NOT compress source to save space (merged lines, dropped breaks or blank lines); a multi-member class MUST span ≥ members × 2 lines. [enforce: S+R]
- 3.5 Each delivery MUST be independently reversible and build on its own; MUST NOT mix a feature with repo-wide formatting, bulk renames or directory moves. [enforce: R]
- 3.6 Migrations: if deployed environments must stay compatible, MUST add a new repeatable script, never rewrite old ones; if only dev environments exist, MUST fix the script and the environment together. MUST NOT assume DDL rolls back. Names describe the new capability, not the fix. [enforce: S+R]

## §4 Verification

- 4.1 "Verified" MUST include the full command, ≥ `10` trailing output lines and the exit code; otherwise write "Not verified: <reason> + residual risk". "Looks correct" or static reading MUST NOT be reported as passing. [enforce: R]
- 4.2 Verification depth MUST match affected behavior × risk; reuse still-valid results rather than re-running everything (subagent self-reports are not results); MUST NOT block a local delivery on unrelated failures. [enforce: A+R]
- 4.3 The chains in P12 MUST NOT be covered by mock tests alone. Tests MUST assert business results and invariants, not internal call order unless the order is the contract. [enforce: T]
- 4.4 Remote data views MUST cover loading, empty, error, retry and forbidden; distinguishable failures MUST NOT collapse into one generic error. [enforce: T]
- 4.5 Backend delivery MUST pass `cd backend && ..\.venv\Scripts\python -m pytest` (includes Node tests); changes in `backend/knowledge/` add `cd backend/knowledge && uv run --locked --extra dev pytest`. Frontend MUST pass `cd frontend && npm run build && npm test`. Use `pwsh` 7 or cmd, not PowerShell 5.1. All exit 0. [enforce: S+T]

## §5 Records and language

- 5.1 Every round with file changes MUST append one record (≤ `40` lines) to the root `handoff.md` with the fields `时间 / 分支 / 基线 / 目标 / 关键决策 / 结果 / 改动文件 / 证据 / 影响 / 遗留`. Append only; no record without changes; no credentials or personal data. [enforce: R+S]
- 5.2 A rejected design MUST be recorded with reason, misuse scenario and correct approach, marked `〔已否决〕`; it MUST NOT be proposed again; if the premise changed, state what changed first. [enforce: R]
- 5.3 One-off investigations MUST NOT create long-lived docs. [enforce: R]
- 5.4 Agent-read text (AGENTS.md, delegation prompts and replies, `_bmad-output/` specs and plans) MUST be English. User/developer-read text (`README.md`, `docs/`, `backend/knowledge/README.md`, `handoff.md`, UI copy, replies to the user) MUST be Chinese. Switch on rewrite. [enforce: S+R]

## §6 Governance

- 6.1 This file MUST hold ≤ `40` rules; before adding one, MUST check whether an old rule can be merged or removed. [enforce: S]
- 6.2 This file MUST stay ≤ `120` lines / `12` KB; when over, move details out before adding rules. `python scripts/check_agents.py` checks limits and budget; if the budget fails, add automation before rules. [enforce: S]

## §7 Roles and frontend

- 7.1 `taste` (with `component-taste.md`) decides visual taste; Ant Design X (`@ant-design/x`) supplies chat components and states; `Apple HIG` fills interaction and accessibility gaps. Before a UI change, MUST read the §B4 skills in full; if a path is missing, stop and ask. MUST reuse fitting X components for chat and streaming input, map design tokens in the global `ConfigProvider`/`XProvider`, and adjust locally only via public `classNames`/`styles`. MUST NOT use clashing default blue, harsh borders, duplicate components, deep internal selectors or magic numbers; MUST NOT drop to bare native controls, redundant labels or less detail to meet accessibility or §3.3 (split style files instead). [enforce: A+R]
- 7.2 A new or changed layout MUST first fix the main task, single visual focus, region roles and wide/narrow reading order. Brand and core navigation/toolbar items MUST fit one line; rare actions MUST NOT take focus; buttons MUST be grouped by scope (page/list/object) with clear primary, secondary and destructive roles. [enforce: A+R]
- 7.3 Before UI edits, MUST list rules and acceptance items. Render affected pages in a real browser at desktop and narrow widths with representative, empty and error states. Save screenshots in `tmp/` and inspect by eye. Report paths and check for unintended Chinese label/button wraps, harsh borders or fixed-height inner scroll boxes. Check size/radius balance and surface hierarchy. Both visual review and §4.5 MUST pass. [enforce: R]
- 7.4 **Orchestrator** (`gpt-6.3-astra`) leads, splits work, sets contracts backend first, delegates and accepts. Write only `AGENTS.md`, `handoff.md`, `_bmad-output/` (from subagent reports), `scripts/delegate.py`, `scripts/check_*.py`. Never commit or push. Delegate what and why. Relay UI requests without design input. Review host results, screenshots and diffs. Report only observed symptoms. Answer via `--resume`. Escalate only L2/L3, §B2 or requirement trade-offs. Report CLI failure. No fallback or takeover. [enforce: S+R]
- 7.5 **Backend Codex** (`gpt-6.3-astra`, effort high), `python scripts/delegate.py backend "<task>"`: scope `backend/` `docs/` `README.md` `start.sh` `local-dev.mjs` `compose.wechat.yaml`, runtime `scripts/`, `tmp/`. [enforce: S]
- 7.6 **Frontend Antigravity** (`gemini-4-neon-high`, effort high), `python scripts/delegate.py frontend "<task>"`: owns UI design and code and §7.1–7.3; scope `frontend/` `tmp/`; `--interactive` for approvals. [enforce: S]
- 7.7 `delegate.py` MUST fail out-of-scope writes (exit 3), rerun role §4.5 checks on host, resume the recorded session with failures ≤ 2 times (exit 5) and save each diff as `tmp/delegate/<stamp>-<role>.patch` for `git apply -R`. [enforce: S]

## Appendix A Parameters (unfilled values do not apply)

| # | Parameter | Value |
| --- | --- | --- |
| P01 | Max lines per file | 600 |
| P02 | Max lines per function | 80 |
| P03 | Max chars per source line | 160 |
| P04 | Max semantic change per delivery | 400 |
| P05 | Min `S+T` share | 45% |
| P06 | Max `A+R` share | 55% |
| P07 | Max lines per handoff record | 40 |
| P08 | Min evidence output lines | 10 |
| P09 | Baseline file | `quality-baseline.json` |
| P10 | Controlled operations | §B2 |
| P11 | Sources of truth | §B1 |
| P12 | Chains needing non-mock tests | knowledge batch import writes and overwrite permission · model pool failover · message dedup and allow-list triggers · console-db Alembic chain |
| P13 | Contracts and consumers | §B3 |

## Appendix B Project

- **B0 Product**: Design for web chat first (`frontend/chat.html`: streaming, tools, memory, review, trace). All future channel development is limited to web chat and one personal WeChat account. WeChat reuses chat with allow-lists and @-mention triggers. Shared: admin console (`frontend/index.html`); knowledge base (`backend/knowledge`) for an employee assistant: travel, expense, HR rules (public PRC rules + a fictional firm's); no answer beyond evidence; travel expense demo. Legacy names (`myproject_kb`, `MYPROJECT_KB_*`, `.qq-console`) stay until a rename plan is approved.
- **B1 Sources of truth**: `backend/console-db/database-name.json` names the application PostgreSQL database (`echo_console`). The Alembic graph in `backend/console-db/` owns accounts, chat history, channel state, deduplication, reminders, tracing, knowledge documents, pgvector embeddings, workflows and travel tickets. Deployment configuration and external bridge login volumes have separate owners. Frontend state is derived; `.env` is deployment config; browsers never store model keys; build output and `tmp/` are derived or evidence.
- **B2 Controlled operations**: `alembic upgrade/downgrade` · deleting Postgres volumes or `.qq-console/` data · rewriting existing `backend/console-db/versions/` scripts · changing `.env` or model keys · sending real chat or knowledge text to a real model endpoint · `git reset --hard` / `push --force` · deleting acceptance evidence.
- **B3 Contracts and consumers**: backend HTTP API (`console-api.mjs`, knowledge `http_contract.py`) → frontend `*-api.js` → tests on both ends; knowledge Python interface → `knowledge-runtime.mjs` → web chat / WeChat; models → Alembic → PostgreSQL integration tests.
- **B4 Required reading**: UI/style → `~/.codex/skills/taste/SKILL.md` and `~/.codex/skills/apple-hig-web-design/SKILL.md`; components → also `~/.codex/skills/taste/component-taste.md`; scope or runtime → `README.md`, `docs/local-console.md`; models or migrations → `backend/console-db/`, `backend/knowledge/src/myproject_kb/`.
