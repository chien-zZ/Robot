---
title: Chat workspace and self-service account menu
type: feature
ticket: ''
created: 2026-12-07
status: implemented-locally
baseline_revision: 3ab23db97003245ab15bc19d550b3302dacde251
route: full
route_source: auto
risk: high
context: [AGENTS.md, README.md, docs/local-console.md]
---

<frozen-after-approval>

## Intent

A signed-in web user can start an independent conversation, resume a previous one, and manage their own account from the chat workspace. Existing web messages appear together as one continuable legacy conversation. Work against the existing dirty tree with the user's approval.

## Boundaries and acceptance

- Given existing history, opening the workspace exposes one legacy conversation whose messages and follow-up context remain available after reload.
- Given two conversations, switching and sending follow-ups keeps context, history and revisions separate. Late reads and streaming updates cannot change another conversation's visible transcript. Another account cannot read or mutate either conversation.
- Given a new conversation, welcome prompts and the composer work. After a first successful question the history list identifies it. Account-wide reminders and existing showcase, streaming, stop and resend remain reachable.
- Given the desktop layout, the sidebar offers new and historical chats, the active conversation occupies the main pane, and clicking the sidebar account avatar/name opens the account menu. On narrow screens the sidebar is accessible in a drawer.
- Given an authenticated user, edit and reload display name and avatar, handle upload failures, change password with the current password and sign back in, or log out. Preserve ordinary login and admin callers.
- Given a remote view, cover loading, empty, error, retry and forbidden states. Use the installed Ant Design X components, theme tokens, taste and HIG rules. Inspect real browser desktop and narrow screenshots including empty and error states.

</frozen-after-approval>

## Code map and implementation

- Reuse `backend/console-fleet.mjs`, `conversation.mjs`, `reply.mjs` and `web-chat.mjs` for account-owned SQLite threads, existing conversation memory, stream revisions and reminder delivery.
- Extend the shared routes in `backend/console-api.mjs`, `console-auth.mjs` and `console-accounts.mjs` for self-service. Use a new PostgreSQL revision. Preserve prior revisions and existing edits. Do not run B2 operations.
- Reuse `frontend/chat.html`, `src/chat.js`, `src/chat-ui.jsx`, `src/auth.js`, the existing XProvider, markdown renderer, welcome, sender and showcase. Update `frontend/dev.mjs` to match the API and use separate modules for new concerns.
- Refresh based on the current selected conversation. Handle account changes, aborted requests and the latest-turn restriction. Keep persisted account and chat data server-owned.

## Frontend HTTP contract

All routes require the existing session cookie. Writes require the existing same-origin `Origin` check. The server takes ownership from the authenticated account. A valid thread ID that is missing or belongs to another account returns the same `404 {message}`. Successful responses below use `200`.

| Method and path | Request and response |
| --- | --- |
| `GET /api/chat/threads` | Returns `{threads: [{id, title, updatedAt}]}`, newest activity first. IDs are UUIDs or the account-scoped literal `"legacy"`. `title` is a string or `null`. `updatedAt` is a UTC ISO 8601 string or `null` for legacy activity without a stored timestamp. An account with no threads receives `{threads: []}`. Existing retained history appears as one legacy entry. |
| `POST /api/chat/threads` | Send JSON `{}`. Returns `{thread: {id, title: null, updatedAt}}` and persists the empty thread immediately. The first accepted question supplies the title. |
| `GET /api/chat/history?threadId=<id>` | Returns the existing `{history: [{question, reply}]}` shape, oldest to newest, with up to 256 retained turns. Omitting `threadId` preserves the legacy read, including `{history: []}` when empty. |
| `POST /api/chat` | Send JSON `{question, threadId?, mode?, revises?, requestId?}`. Existing question validation and `mode: "knowledge" \| "model"` stay in place. Omitting `threadId` sends to legacy. JSON callers receive `{answer}`. `Accept: application/x-ndjson` keeps the existing `start`, `delta`, `step`, `correction`, `replace`, `done`, and `error` events. `revises` is the latest live `start.id` in that thread and requires streaming. Optional `requestId` is a client UUID used as the turn ID. An already claimed ID in that thread, a pending turn, or an invalid revision returns `409` before streaming. The same request UUID can be used independently in another thread. |
| `GET /api/chat` | Keeps the account-wide `{reminders: [{code, text}]}` response. |
| `GET` or `POST /api/me/profile` | Both return `{displayName, avatarUrl}`, with `null` for unset values. POST takes `{displayName}` with 1–60 characters after trimming. `/api/me`, login, and the admin user-list payloads keep their current fields. |
| `GET` or `PUT /api/me/avatar` | PUT takes raw PNG, JPEG, or WebP bytes up to 2 MiB and returns the updated profile. Validate the decoded image, reject dimensions over 4096 pixels on either side, and store a metadata-free WebP at up to 512 pixels on its longest side. `avatarUrl` is a versioned same-origin URL such as `/api/me/avatar?v=<version>`. GET serves `image/webp` with `Cache-Control: no-store`, or `404` if unset. Oversize input returns `413`, unsupported media `415`, and invalid image data `422`. |
| `POST /api/me/password` | Send `{currentPassword, newPassword}`. Wrong current password or invalid new password returns `422` with the corresponding `field`. A concurrent credential update returns `409`. Success returns `{ok: true}`, clears the session cookie, and requires sign-in with the new password. |

**Frontend handoff.** Add the four new paths to the chat allow-list in [frontend/dev.mjs](/D:/Robot/frontend/dev.mjs:22). Chat routes remain available on the production chat listener and the local API with chat enabled. Self-account routes use the shared account router.


## Verification

- Backend role runs focused Node tests, including persistent SQLite and HTTP contract checks, host runs the §4.5 pytest harness; no shared/live databases, no real model calls.
- Frontend role runs build and tests and captures desktop and narrow screenshots under tmp/. Verify opening history, new chat, restoring a selected thread, switching during async work, profile/avatar/password and logout.
- Review observed diff and evidence against the current working-tree baseline, protecting concurrent edits. Record actual results and outstanding checks in handoff.md.

## Local review results, 2026-12-08

- The backend pytest harness passed all six items, including its Node and isolated database checks. See `tmp/delegate/20261208-000113-host-backend.log`. The focused Node run reported 31 passes in `tmp/chat-account-workspace-backend-node-final.log`.
- The final frontend build and all 82 tests passed. See `tmp/delegate/20261208-135848-host-frontend.log`. Coverage includes stale history/list reads, late account responses, avatar upload errors, password changes and logout. The account HTTP suite checks profile readback, private avatars, revoked sessions and signing in with the new password.
- The host browser exercised synthetic populated, empty and failed history at 1280 and 375 CSS pixels. After the narrow-title fix, toolbar, composer and send button fit at both widths; Tab and Escape checks passed. See `tmp/chat-workspace-qa/host-final.log`, `final-*.png` and `desktop-account-menu.png`.
- Both scoped rollback patches pass `git apply -R --check`. Use `tmp/delegate/chat-workspace-{backend,frontend}-only.patch` to isolate feature edits from concurrent work. The initial backend wrapper recorded concurrent edits as out-of-scope; only the scoped patch was reviewed for rollback.
- Release gates remain open. The combined change exceeds P04. The repository quality check reports the independently edited 834-line `frontend/src/holo-card.css`. No live migration, deployment or live model call was performed. The running account database needs revision `0004_account_workspace` to use the new backend.
