---
title: 'Use daily startup by default on Linux'
type: 'chore'
created: '2026-12-02'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent">

## Intent

Make the default Linux entry point start the installed console using the daily sequence in the deployment manual. Keep full deployment explicitly selectable for installation and upgrades.

</frozen-after-approval>

## Implementation Notes

- Daily startup checks deployment state and the database volume, starts configured containers using local images, waits for PostgreSQL, starts the installed unit and probes HTTP and container status. Repeating it reuses running services.
- Full deployment remains available with `--deploy`. Both paths share a lock, ownership checks, readiness and service probes.

## Review Triage Log

- High, fixed: an interrupted deployment could start a worker with a mismatched schema. The fixture exercises the pending marker and explicit recovery.
- High, fixed: Compose could recreate a missing database volume. Daily startup first inspects its resolved name.
- Medium, fixed: the fixture independently models configured and running services and checks the diagnostic for a stopped account.
- Low, addressed: the implementation notes above record the daily sequence and its repeated invocation independently of the manual.
