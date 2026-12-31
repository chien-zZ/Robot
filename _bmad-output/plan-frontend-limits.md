---
title: 'Limit frontend deployment resource use on Linux'
type: chore
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '1fb542c6464816c48f25689ef6d1d4d11df1b6ce'
route: full
route_source: auto
risk: medium
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: [AGENTS.md, docs/deploy-console.md]
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

Frontend installation and compilation compete for resources on a 2-vCPU, 2-GiB server. The operator accepts slower deployment and a longer maintenance window.
Keep the current server build. Success means both npm process trees run within observable resource limits and produce the existing assets without changing the daily service.

## Boundaries & Constraints

**Always** preserve the command, working directory, invoking identity, prepared Node runtime, npm configuration, lock and failure handling.
Limit CPU to 0.75 core, apply memory pressure at 768 MiB and cap memory at 1 GiB. Target 20 MB/s reads and 10 MB/s writes per backing device.
Prevent build swap use where supported. Keep these settings transient.

**Never** transfer builds off-host, raise costs, modify host-wide settings, run npm with elevated privileges on behalf of an unprivileged caller, or retry failures without limits.
Keep backend installation, migration, service start and local development outside the limits.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected behavior | Error handling |
|---|---|---|---|
| Install or update | Supported host | Run both stages under limits | Identify failing stage |
| Missing CPU, memory or required disk controls | Preflight fails | Leave existing service running | Explain missing capability before pending marker |
| npm failure or memory kill | Deployment underway | No migration or restart | Preserve pending state and exit nonzero |
| Daily startup | Existing installation | No new probes or limits | Existing checks remain |

</frozen-after-approval>

## Code Map

- `start.sh` dispatches deployment. Keep its interface and daily path.
- `scripts/prepare_console.sh` prepares PATH before the pending marker and stops the service before replacing dependencies. Reuse its stage trap.
- `scripts/console_runtime.sh` owns locking and service management. Keep those responsibilities intact.
- `frontend/build.mjs` already serializes main and optional travel builds. Keep esbuild options and assets.
- `backend/tests/start_console.sh` uses an isolated command driver and copies scripts explicitly.

## Tasks & Acceptance

- [x] In `scripts/prepare_console.sh` preflight temporary systemd scopes before downtime. Resolve checkout and npm cache devices. Check effective cgroup v2 controls inside the scope.
- [x] Run only frontend ci and build through the same limiter, with GOMAXPROCS=1. Log stages and limits without secrets.
- [x] Extend `backend/tests/start_console.sh` to exercise the matrix, environment preservation, retries and first install.
- [x] In `docs/deploy-console.md` document requirements, failure recovery, limits, downtime and how to inspect enforcement.

**Acceptance Criteria**
- Given a supported host, when either deployment mode runs, then both npm trees inherit the limits and original identity, and health checks still run.
- Given a missing required controller, when deploying, then the previous service stays up and no pending marker is created.
- Given a failed frontend command, when the script exits, then the stage is reported and no unrestricted retry occurs.
- Given a daily start, when the service starts, then it receives no deployment limits.

## Implementation Notes

- Linux scopes isolate npm and its children. The fixture checks failure propagation, launch environment and recovery.
- WSL checked kernel controls separately from a disposable Docker build with 0.75 CPU, 1 GiB and no swap. Memory peaked at the cap without OOM kills.
- Final backend suite passed 29 tests. No live ECS deployment. Unrelated automatic fixture edits were reversed.

## Plan Change Log

## Review Triage Log

Quick review. High 0, medium 3, low 2, false 1, maybe-false 0.
- Medium, patched. Separate dependency, asset and cache mounts are now inspected and tested.
- Medium, patched. Inverse device tree traversal rejects unresolved leaves even when other branches resolve.
- Medium, patched. Subshell cache discovery preserves exported cache settings.
- False for pending build work. esbuild refs the child for active builds and both builds are awaited. The final events check is a snapshot and does not promise monitoring after npm exits.
- Low, patched. Fresh deployment failure advice now distinguishes installation from updates.
- Low, resolved. The orchestrator appended handoff.md after final checks.

## Design Notes

Reuse one synchronous limiter for both stages. Resolve the actual storage device instead of assuming a disk name. Avoid passing credentials in command arguments.
CPU priority alone cannot enforce a bandwidth ceiling. Short-lived scopes isolate descendants from the persistent service.

## Verification

- `bash backend/tests/start_console.sh` exercises the isolated deployment fixture.
- `cd backend && ..\.venv\Scripts\python -m pytest` runs the host suite.
- `python scripts/check_quality.py` checks repository limits.
- On an available disposable Linux system, inspect cpu.max, memory.high, memory.max, memory.events and io.max during real frontend work. Report unavailable coverage explicitly. Do not deploy to production.
