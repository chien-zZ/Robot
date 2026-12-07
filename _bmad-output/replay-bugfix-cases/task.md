Task: record AFTER-fix answers from the REAL model for a "Bug 修复历史" page (interview showcase). Evidence only; do not change product code.

User approval (AGENTS.md §B2, 2026-12-06): the user explicitly approved sending the replay questions below to the real model endpoint(s) already configured in this project. Approval covers only these questions. Do NOT change `.env`, model keys or saved model settings. Do NOT send anything to real QQ/WeChat accounts: no NapCat or WeChat delivery, no messages to real contacts or groups.

How:
- Write a replay script under `tmp/replay-bugfix-20261206/` (not under `backend/`), plus its outputs in the same folder.
- Drive the real reply pipeline used in production (`replyHandler` / `respond` in `backend/reply.mjs`, web channel path and the QQ/WeChat plain-text format path), with the model pool read from the existing saved settings. Use a fresh, disposable data/state directory for conversation memory, reminders and traces, so the live `.qq-console/messages.sqlite3` is not modified. For QQ/WeChat format cases, stub only the outbound platform sender; the model call must be real.
- Each case runs in its own fresh window/session unless the case says otherwise.

Cases (Chinese input verbatim):
- C2 year correction, one session, web channel, two turns: `今年是哪一年` then `今年是2026年了`.
- C2b same two turns through the WeChat plain-text format path (checks no Markdown `**`).
- C3 dated web search, web channel: `今年英雄联盟全球总决赛的冠军是谁`. Needs a candidate with web search; if none is configured, record "skipped: no web-search candidate".
- C8 reminder reschedule, web channel, one session: create a reminder 10 minutes ahead in absolute Beijing time (`请在北京时间 <YYYY-MM-DD HH:MM:SS> 提醒我重放验收。`), then `改到<HH:MM>` one minute earlier. Record both receipts and the reminder id(s); confirm only one reminder exists; cancel/remove it in the disposable store afterwards. Do not wait for delivery.
- C5 knowledge citation, web channel, knowledge mode: if the knowledge service has at least one document, ask one question answerable from it and one that is not (`公司年会在哪里举办？`); otherwise record "skipped: knowledge base empty".

Output per case in `tmp/replay-bugfix-20261206/results.json` and a readable `results.md`: case id, channel, mode, exact input, exact final answer text, step events shown to the user, model candidate id/name that answered, trace id, timestamp. Redact keys, tokens and any personal identifiers.

Report back: commands run, exit codes, ≥10 trailing output lines, which cases ran or were skipped and why, and the file list. No changes outside `tmp/`.
