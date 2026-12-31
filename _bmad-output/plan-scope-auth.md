---
title: 'Reuse deployment sudo authorization for frontend scopes'
type: bugfix
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '030170caf482f22ee763cd7c83bd52836f6c67f2'
route: oneshot
route_source: auto
risk: medium
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: [AGENTS.md, docs/deploy-console.md]
---
<frozen-after-approval reason="human-owned intent">

## Intent

After successful sudo authentication the operator received three separate Polkit challenges and timed out after service stop.
Keep bash start.sh --deploy and the existing systemd limits. Reuse the sudo session to create scopes without interactive Polkit or repeated scope passwords.
Run all project code and npm as the original caller with the prepared PATH, configuration, working directory and permissions.
Preserve root operation, daily startup, fail-closed preflight and failure recovery. Do not change global policy or persist credentials.

</frozen-after-approval>

## Implementation Notes

Reuse frontend_scope in scripts/prepare_console.sh and the kernel checks in scripts/setup_frontend_scope.sh.
Extend backend/tests/start_console.sh and update docs/deploy-console.md.

The launcher uses noninteractive sudo and systemd-run. System setpriv drops privilege before Python restores the caller environment from a pipe.
Both deployment fixtures and a real Linux scope probe passed. The latter used a test broker to simulate existing sudo authorization.
The full host suite passed 29 tests on rerun without edits after a chat recovery assertion failed once.

## Review Triage Log

- Medium, fixed. Exported gid and groups were shadowed. Capture the environment before local assignments and test both values.
- Medium, fixed. Restore the deployment shell's actual directory via procfs to avoid resolving logical PWD again.
- Medium, fixed. Restore umask 077 explicitly and test with simulated sudo umask 022.
- Low, addressed. The fixture simulates elevation. A separate Linux test ran systemd-run and setpriv, checking UID, groups, mask, environment and limits.
- Low, addressed. The host appended handoff.md after verification.

## Verification

- Run bash backend/tests/start_console.sh on Linux as root and a regular user. Check sudo denial before downtime, identity, environment and unchanged limits.
- Exercise real transient scopes with a synthetic non-root command when available.
- Run cd backend && ..\.venv\Scripts\python -m pytest and python scripts/check_quality.py.
