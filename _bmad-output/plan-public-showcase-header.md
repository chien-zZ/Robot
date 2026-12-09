---
title: Public showcase and persistent account header
created: 2026-12-08
status: done
baseline_revision: 3ab23db97003245ab15bc19d550b3302dacde251
route: full
risk: medium
context: [AGENTS.md, docs/local-console.md]
---

## Intent

A visitor can inspect the existing product features and illustrated conversation cases before signing in. The same header stays available in the workspace and hosts the current account at the right. Keep desktop authentication card design and prioritize the form on phones.

## Code map and acceptance

- `backend/console-auth.mjs`, `backend/console-accounts.mjs`, `backend/account-profile.mjs`: reuse display_name for registration and profile edits. Require displayName at registration; old unnamed profiles resolve to the full email. No schema change.
- `frontend/src/auth.js`, `frontend/src/auth.css`, `frontend/src/registration-altcha.js`: shared registration form submits the nickname, invalid values are recoverable, CAPTCHA branding uses its public setting. On narrow screens the login controls should be easy to reach.
- `frontend/src/showcase-ui.jsx`, `frontend/chat.html`, `frontend/index.html`: use the existing showcase and its evidence in the fixed header on both entry points before and after sign-in. Opening it and returning preserves the current form or conversation. All private endpoints keep existing access checks.
- `frontend/src/chat-sidebar.jsx`, existing account menu, profile dialogs and clients: move the account trigger to the far right, preserving actions, accessibility and logout. Long names and legacy email addresses must fit on narrow screens.
- Check required backend and frontend suites. Inspect actual desktop and mobile screenshots for guest, signed-in, empty and error states. Record evidence and rollback patches in handoff.

## Implementation notes

- Backend host verification and isolated rollback patch are recorded in `tmp/delegate/20261208-180602-host-backend.log` and `tmp/delegate/20261208-180111-backend.patch`.
- Frontend host build and all 88 tests completed successfully, recorded in `tmp/delegate/20261208-182828-host-frontend.log`. Reviewed actual narrow login, registration, error, guest case and signed-in screenshots, and desktop login, under `tmp/public-header-qa/`.
- Frontend and documentation rollback patches: `tmp/delegate/20261208-180645-frontend.patch`, `tmp/delegate/20261208-182858-backend.patch`.
