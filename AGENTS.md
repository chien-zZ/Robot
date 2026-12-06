# AGENTS.md — AI development rules (`回声`)

> `回声` (repo `Robot`) is a web chat agent, a QQ/WeChat bot proxy and a knowledge base behind one admin console (§B0).
>
> **Enforcement tags** (every MUST rule carries one): `S` static check (script/CI) · `T` dynamic check (tests) · `A` prior approval (human) · `R` post-hoc audit (sampling)

## §0 Meta rules (do not delete)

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
- 2.2 When a contract with several consumers changes (API shape, permission codes, events, enums, auth), MUST verify every §B3 consumer; one passing consumer is not proof. [enforce: T]

## §3 Changes

- 3.1 MUST read target files, relevant rules and the working-tree state before acting; existing code shows behavior, not intended design. [enforce: R]
- 3.2 Before adding code, MUST search for an existing implementation of the same responsibility and state the reuse decision; MUST NOT create a second one or a second source tree. [enforce: R]
- 3.3 Countable limits: file ≤ `600` lines · function ≤ `80` lines · source line ≤ `160` chars · semantic change per delivery ≤ `400` lines. Existing worst cases live in the baseline (P09), may only shrink, and MUST NOT be hand-edited. `scripts/check_quality.py` checks all but JS function length and delivery size. [enforce: S+R]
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
- 7.3 Before a UI change, MUST list applicable rules and acceptance items. Before delivery, MUST render affected pages in a real browser (desktop and narrow, representative data, empty/error), save screenshots in `tmp/` and review them by eye, not by DOM assertions. The report MUST give screenshot paths and four checks: no unintended wrapping of Chinese labels/buttons; no harsh borders or fixed-height inner scroll boxes; balanced sizes and radii; clear surface hierarchy. Visual review and 4.5 MUST both pass. [enforce: R]
- 7.4 **Orchestrator Claude** splits tasks, sets cross-end contracts (backend first), delegates and accepts. It writes only `AGENTS.md`, `handoff.md`, `_bmad-output/` (from subagent reports), `scripts/delegate.py`, `scripts/check_*.py`; MUST NOT edit other files or run `git commit`/`push`. Delegation says what and why, passing user design requirements faithfully; MUST NOT invent or imply UI design (layout, size, icon, color, interaction). Acceptance reviews host results, screenshots and diffs; feedback names observable symptoms only. Claude answers subagent questions via `--resume`, escalating only L2/L3, §B2 or requirement trade-offs. If a CLI is unavailable, report it; never do the work. [enforce: R]
- 7.5 **Backend Codex** (`gpt-6.2-sol`, effort high), `python scripts/delegate.py backend "<task>"`: scope `backend/` `docs/` `README.md` `start.sh` `local-dev.mjs` `compose.wechat.yaml`, runtime `scripts/`, `tmp/`. [enforce: S]
- 7.6 **Frontend Antigravity** (`gemini-4-neon-high`, effort high), `python scripts/delegate.py frontend "<task>"`: owns UI design and code and §7.1–7.3; scope `frontend/` `tmp/`; `--interactive` for live permission prompts. [enforce: S]
- 7.7 Each `delegate.py` run MUST fail writes outside scope (exit 3), re-run the role's 4.5 checks on the host and resume the recorded session with failures for ≤ 2 rounds (exit 5), and save its diff as `tmp/delegate/<stamp>-<role>.patch` for `git apply -R`. [enforce: S]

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

- **B0 What `回声` is** (product name; repo `Robot`): an admin console (`frontend/index.html`) over (1) a web chat agent (`frontend/chat.html`: streaming, tools, memory, review, trace); (2) a QQ/WeChat bot proxy (QQ via NapCat containers, one personal WeChat, allow-lists, @-mention triggers); (3) a knowledge base (`backend/knowledge`, imported from another project) serving cited answers to all channels, plus a travel reimbursement workflow demo. Legacy names (`myproject_kb`, `MYPROJECT_KB_*`, `qq_console`, `.qq-console`) stay until a rename plan is approved.
- **B1 Sources of truth**: admin PostgreSQL `qq_console` (schema by Alembic in `backend/console-db/`); chat history, dedup and reminders in `.qq-console/messages.sqlite3`; knowledge in `.qq-console/knowledge.sqlite3` (`myproject_kb migrate`); travel demo in its own PostgreSQL. Frontend state is derived; `.env` is deployment config; browsers never store model keys; build output and `tmp/` are derived or evidence.
- **B2 Controlled operations**: `alembic upgrade/downgrade` · deleting Postgres volumes or `.qq-console/` data · rewriting existing `backend/console-db/versions/` scripts · changing `.env` or model keys · sending real chat or knowledge text to a real model endpoint · `git reset --hard` / `push --force` · deleting acceptance evidence.
- **B3 Contracts and consumers**: backend HTTP API (`console-api.mjs`, knowledge `http_contract.py`) → frontend `*-api.js` → tests on both ends; knowledge Python interface → `knowledge-runtime.mjs` → web chat / QQ / WeChat; models → Alembic → PostgreSQL integration tests.
- **B4 Required reading**: UI/style → `~/.codex/skills/taste/SKILL.md` and `~/.codex/skills/apple-hig-web-design/SKILL.md`; components → also `~/.codex/skills/taste/component-taste.md`; scope or runtime → `README.md`, `docs/local-console.md`; models or migrations → `backend/console-db/`, `backend/knowledge/src/myproject_kb/`.
