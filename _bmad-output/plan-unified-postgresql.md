---
title: Consolidate application data in PostgreSQL
type: refactor
ticket: ''
created: 2026-12-10
status: complete
baseline_revision: 93d139ae766b34943872eb8fb32e39becbd013e2
route: full
route_source: auto
risk: high
context: [AGENTS.md]
---

<frozen-after-approval>

## Intent

All application-owned persistent records belong in the managed `echo_console` database. Store dense knowledge embeddings in PostgreSQL vector columns and rank them with pgvector. A new installation can initialize an empty database and operate web chat, both channel adapters, knowledge retrieval, tracing and travel workflows using one database and one recoverable logical backup.

## Boundaries and constraints

Preserve the web chat lifecycle at the recorded baseline, existing HTTP interfaces, workspace visibility, credential encryption and redaction. The user confirmed that old records require no import. Leave current developer files and Docker volumes in place. Use disposable databases for verification. External bridge login volumes and deployment configuration retain their current owners.

</frozen-after-approval>

## Code map and execution

- [x] `scripts/setup_console*.py`, `scripts/prepare_console.sh`, `backend/console-db/versions/0005_console_vector.py` and deployment docs. Reuse the managed PostgreSQL 16 setup, Alembic graph, backup mechanism and volume identity checks. Provide a vector-capable image, extension preflight, new revision and image preparation for offline deployment.
- [x] `backend/console-settings.mjs`, `backend/console.mjs`, `backend/console-fleet.mjs`, `backend/reply.mjs`, `backend/conversation.mjs`, `backend/web-*.mjs`, reminders, profiles and channel adapters. Pass the canonical pool through storage entry points. Preserve atomic admission, one accepted response, restart-safe deduplication, credential revocation, per-account thread visibility and independent reminder delivery.
- [x] `backend/agent-trace*.mjs`, `backend/trace-query.mjs`, `backend/knowledge/src/myproject_kb/agent_trace.py`. Use shared PostgreSQL trace tables, ordered events, payload limits, retention and scope cleanup. Preserve failure handling and CLI diagnostics.
- [x] `backend/knowledge/src/myproject_kb/{db,embedding,search,documents,folders}.py`, runtime CLI and service bootstrap. Preserve sparse/lexical search and batch overwrite semantics. Use SQL vector distance with workspace, visibility, signature and dimension filtering. Run against the same database as the account store. Keep model secrets out of command arguments, browser responses and logs.
- [x] `backend/knowledge/src/myproject_kb/runs*`, travel demo and fixtures. Keep workspace ownership, idempotent ticket recovery and table provenance. Initialize in the same database without requiring it to contain only workflow tables.
- [x] Update current README, deployment and local setup, knowledge instructions, demo, maintenance, backup and restore commands and AGENTS B1 after the runtime cutover. Historical records stay historical.

## Acceptance and verification

- Given an empty managed test instance, when initialization is run twice, the database has one current revision per managed graph and can run a vector distance query both times. A logical restore into an empty test database preserves queries and synthetic records.
- Given two account and workspace identities, when they exercise durable chat, reminder delivery and document access, only the owner's results are visible, restart and concurrent admission preserve uniqueness, and a deleted thread remains deleted. Verify using real PostgreSQL and local synthetic providers.
- Given different embedding signatures and dimensions and hidden documents, when searching, the nearest authorized documents are ordered correctly. No live model is required. Exercise empty data, unavailable embedding service, retry, denied overwrite, and repeated workflow submission after response loss.
- Given one configured database and no SQLite files, when the web, QQ/WeChat, knowledge and trace entry points start, they do not create or open an application SQLite file or rely on a second database.
- Run the complete backend and knowledge suites, focused non-mock PostgreSQL tests, shell deployment tests as supported, `python scripts/check_quality.py` and `python scripts/check_agents.py`. Check affected frontend contract consumers if interfaces change.

## Implementation notes

The first slice introduced the PG16 image, `0005_console_vector` and extension-aware setup and backup tests. The existing source of truth for the database name remains `backend/console-db/database-name.json`. A host-owned tmpfs instance was upgraded twice and returned cosine distance 1 for two orthogonal vectors.

Host verification: `tmp/delegate/20261210-170223-host-backend.log`, `tmp/delegate/20261210-164825-host-knowledge.log`, `tmp/delegate/20261210-163653-host-frontend.log`, and `tmp/console-pgvector-slice/host-cutover-verified.log` exited 0. Linux deployment control flow passed in an isolated shell fixture. No production deployment or real channel sign-in was performed.
