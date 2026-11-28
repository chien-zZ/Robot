---
title: 'Compact admin and relaxed web chat'
type: 'feature'
created: '2026-11-28'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: ['{project-root}/AGENTS.md']
---

<frozen-after-approval reason="human-owned intent">

## Intent

**Problem:** The two Echo entry points feel visually busy and lack a clear distinction between administration and conversation.

**Approach:** Use a flat, compact admin shell with an aligned instance list and persistent adjacent details. Give web chat a quieter reading area and a clearly anchored, softer composer. Share the existing typography and green accent.

- Given a wide admin view, when an operator opens Robots, then a stable left menu precedes a compact name, platform and status list, with selected-instance details on its right.
- Given an operator selects another visible instance, when its details appear, then the list retains its scroll position and the selected row has a visible and programmatic state.
- Given a narrow admin view, when the columns reflow, then navigation, instance list and details stay accessible in reading order. Add belongs to the list, refresh to the page, and account actions to the detail.
- Given a chat visitor opens the page or reads a long response, when messages scroll, then the title and composer occupy clear regions, the reply remains readable, and send stays visible at normal viewport heights.
- Given empty lists, denied requests, failures and existing chat states, when they occur, then the corresponding current recovery and authorization flows still work.

</frozen-after-approval>

## Implementation Notes

- Footprint is limited to frontend shell, styling, instance presentation and selection, existing regression coverage and the delivery record. The work requires no migration, deployment or external mutation.
- Reuse the shell and route handling in `frontend/index.html` and `frontend/src/app.js`, the list and detail actions in `frontend/src/robots.js`, existing status and spacing tokens in `frontend/src/app.css`, and chat markup and styles in `frontend/chat.html` and `frontend/src/chat.css`. The chat event and reminder code stays outside the edit.
- Taste Visual Hierarchy, Restraint and Navigation support a flat sidebar and a readable list as the first workspace focus. Verify current-route indication, panel order and narrow reflow.
- Taste Spacing Rhythm, Fighting CTAs, Tables and Buttons support aligned list columns and actions grouped by scope. Verify representative rows, logical tab order, visible focus, and meaningful text states with Apple HIG Components and Verification.
- Taste Typography as Structure, Consistency & Systems and Responsive Awareness support a constrained reading measure, a relaxed chat rhythm, and a radius derived from the shared tokens. Verify long responses and short, narrow, light and dark viewports, including scroll, control sizes and message consistency.
- Desktop keeps navigation, list and details side by side. At 65rem the details move below the list. At 48rem the four navigation labels move above the workspace.
- Selection keeps the visible list while fetching current server state. The former detail controls are inert during the request. A successful response restores list scroll and focuses the current details. Refresh also preserves the list offset.
- Browser evidence and test commands are recorded in the corresponding handoff entry.

## Review Triage Log

- Medium, fixed. The first implementation reused the loaded instance snapshot. Selection now waits for the server and handles authorization and failure through the existing route.
- Medium, fixed. A response from a former instance poll could refresh the new view. Poll callbacks check the view generation after awaiting the response, and a regression test covers the stale response.
- Low, fixed. Forced colors gave the selected state and keyboard focus the same outline. Browser review confirmed a 1px selected outline and a 2px focus outline.
- Medium, fixed. Route selection needed interaction coverage. Browser checks exercised pending selection, keyboard activation, detail focus, selected state and scroll preservation across selection and refresh.
- Medium, fixed. Browser results and delivery evidence are in the appended handoff entry.
