---
title: 'Admin Knowledge Base Batch Upload (Folder / ZIP / Preview / Resumable Dock)'
type: feature
ticket: ''
created: '2026-12-03'
status: in-progress
baseline_revision: 'b05ba6378dc2fd42554ae9aa1d81644a72d7fc1c'
route: full
route_source: auto
risk: medium
review: ''
review_source: ''
lenses_ran: []
review_loop_iteration: 0
context:
  - _bmad-output/forge-kb-batch-upload/forge-kb-batch-upload.md
  - AGENTS.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Admin knowledge base upload currently supports only single files, making multi-document and structured folder ingestion tedious and error-prone, with no preview before committing or recovery if interrupted.

**Approach:** Upgrade admin knowledge base upload to support multi-file, local folder, drag-and-drop directory, and `.zip` archive ingestion with mandatory pre-upload tree preview, strict workspace deduplication, opt-in same-folder filename replacement, and a global floating progress dock backed by IndexedDB for resumable batch execution.

**Success Signal:** An admin can drop or pick a nested folder (including empty subdirectories) or `.zip`, review the exact post-import folder tree plus duplicate/conflict statuses before confirming, run the batch while navigating other admin tabs, and resume an interrupted batch after refresh without re-picking files.

## Boundaries & Constraints

**Always:**
- Preserve top-level folder under the current target folder and create all empty subdirectories; preview must explicitly show the resulting folder hierarchy.
- Enforce strict workspace SHA-256 deduplication with zero DB schema migrations; duplicates are listed individually with existing locations and cannot be force-uploaded.
- Enforce single-batch caps: max 200 files, ZIP max 100 MB; per-file limits stay `.md` ≤ 4 MB and `.txt/.docx/.pdf` ≤ 2 MB; auto-ignore `__MACOSX/`, `.DS_Store`, `Thumbs.db`, `~$*`, and hidden files.
- Preflight endpoint `POST /v1/documents/preflight` must strictly filter by `caller.workspace`, `visibility`, and `caller.principal` (never leak private documents of another owner) and cap at 200 items.
- Same-folder same-filename with different content defaults to skipped and allows opt-in per-file overwrite via `PUT /v1/documents/{id}` (blocked when `can_manage` is false or multiple same-named docs already exist in that folder).
- Intra-batch duplicate content keeps the first file and marks subsequent copies as skipped.
- Clear IndexedDB batch state on logout, 401 expiry, user discard, or after 24h TTL; gracefully fall back to in-memory execution on `QuotaExceededError` or unavailable IndexedDB.
- Follow `AGENTS.md` §3.3 (≤600 lines/file, ≤80 lines/method, ≤160 chars/line) and §7.1–§7.3 (reuse existing CSS tokens, real browser screenshot verification in `tmp/`).

**Never:**
- No cloud/object storage integration.
- No cross-folder physical duplicate uploads or Alembic migrations.
- No `.rar`/`.7z` support or recursive unpacking of nested `.zip` files (nested `.zip` skipped as unsupported).
- No byte-range chunked upload (`tus`) or backend async job queue.
- No breaking changes to existing single-file `/v1/documents` or `/v1/folders` endpoints.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Folder with empty subdirs | Drop/pick `2026制度/` containing `空目录/` and `考勤/请假.md` | Preview shows `当前目录 / 2026制度 [新建]` + `空目录 [新建·空目录]`; confirm creates all folders including empty ones | Non-Chromium button fallback (`webkitdirectory`) shows concise note that drag/ZIP preserves empty subdirs |
| ZIP with GBK names & junk | `.zip` with GBK Chinese filenames, `__MACOSX/`, `.DS_Store`, nested `inner.zip` | Decodes Chinese names via GB18030, ignores junk count, marks `inner.zip` unsupported/skipped | Path traversal (`../` or leading `/`) or >100MB / >200 files rejected before preview with clear message |
| Workspace & intra-batch dup | File A matches existing KB doc; File B1 & B2 share SHA-256 in batch | File A listed as duplicate with existing folder path (unchecked, disabled); B1 importable, B2 marked intra-batch duplicate | Preflight never returns private docs owned by another principal |
| Same-folder filename conflict | Target folder already has `报销.md` with different SHA-256 | Listed as 「同名更新」 unchecked by default; checking it uses `PUT /v1/documents/{id}` | If existing doc not manageable or ambiguous (>1 match), checkbox disabled with reason |
| Route switch & reload resume | Active batch running while switching to `#robots` or refreshing page | Bottom-right dock stays active across routes; reload detects unfinished IndexedDB batch and offers 「继续导入」/「放弃」 | On logout / 401 / discard / >24h TTL, IndexedDB cleared; on `QuotaExceededError`, runs in memory with notice |
| Partial failure & retry | 1 of 5 docs fails with 503/422 | Remaining items finish; summary shows succeeded/skipped/failed + 「重试失败项」 | Clicking 「停止剩余」 halts unstarted items while keeping completed docs |

</frozen-after-approval>

## Code Map

- `backend/knowledge/src/myproject_kb/http_contract.py` -- Add `PreflightItem` / `PreflightRequest` Pydantic models (max 200 items, `visibility`, optional `folder_id`).
- `backend/knowledge/src/myproject_kb/documents.py` -- Add read-only `preflight_batch(path, caller, folder_id, visibility, items)` querying existing folders, SHA-256 duplicates (with `folder_ancestors`), and same-folder filename matches (with `can_manage`).
- `backend/knowledge/src/myproject_kb/library_routes.py` -- Register `POST /v1/documents/preflight` (writer-only, `read_body` limit 128 KB).
- `backend/console-api.mjs` -- Add `['POST', /^documents\/preflight$/]` to `knowledgeAllowed` (lines 190–204).
- `frontend/src/knowledge-api.js` -- Add `preflightDocuments(payload)` and export `MAX_BATCH_FILES = 200`, `MAX_ZIP_BYTES = 100 * 1024 * 1024`.
- `frontend/src/knowledge-zip.js` -- New zero-dependency ZIP reader using central directory + native `DecompressionStream('deflate-raw')` + `TextDecoder('gb18030')` fallback, Zip Slip & size/count guards.
- `frontend/src/knowledge-batch.js` -- New normalization, junk filtering, SHA-256 hashing, directory-tree builder, IndexedDB persistence (`kb-batch-v1`, 24h TTL, quota fallback), and controlled-concurrency (2–3) batch runner.
- `frontend/src/knowledge-batch-dialog.js` -- New preview & confirmation modal (multi-file / folder / ZIP picker + drag-drop, target tree preview, duplicate & conflict controls).
- `frontend/src/knowledge-dock.js` -- New global bottom-right floating progress & resume dock mounted in `#shell`, surviving route changes and clearing on logout/401.
- `frontend/src/knowledge.js`, `frontend/src/app.js`, `frontend/index.html` -- Wire batch dialog entry, refresh active folder on batch completion, mount global dock and clear IndexedDB on logout/401.
- `frontend/src/knowledge-batch.css`, `frontend/src/app.css` -- Split styles for preview tree, status badges, and global dock using existing design tokens (keep `knowledge.css` under 600 lines).

## Tasks & Acceptance

**Execution:**
- [x] `backend/knowledge/src/myproject_kb/http_contract.py` -- Add `PreflightItem` and `PreflightRequest` (1–200 items, valid SHA-256 hex digest, path segments) -- Enforce strict preflight contract.
- [x] `backend/knowledge/src/myproject_kb/documents.py` -- Implement `preflight_batch` returning workspace duplicate info (ACL-scoped) and target-folder filename conflicts -- Enable accurate preview without DB migration.
- [x] `backend/knowledge/src/myproject_kb/library_routes.py` -- Register `POST /v1/documents/preflight` -- Expose preflight endpoint to writers.
- [x] `backend/console-api.mjs` -- Whitelist `POST documents/preflight` in `knowledgeAllowed` -- Proxy preflight through admin console.
- [x] `frontend/src/knowledge-zip.js` -- Implement zero-dependency ZIP reader with GB18030 fallback, empty-dir extraction, Zip Slip & 100MB/200-file limits -- Avoid external dependency while supporting Windows ZIPs safely.
- [ ] `frontend/src/knowledge-batch.js` -- Implement folder/file/ZIP scanner, junk filter, SHA-256 intra-batch dedup, tree builder, IndexedDB queue store (24h TTL + quota fallback), and 2-way concurrent runner -- Core batch engine.
- [x] `frontend/src/knowledge-api.js` -- Add `preflightDocuments` helper -- Connect frontend preview to backend preflight.
- [x] `frontend/src/knowledge-batch-dialog.js` -- Implement batch upload & preview confirmation modal -- Satisfy mandatory preview-before-upload UX.
- [ ] `frontend/src/knowledge-dock.js` -- Implement global floating progress dock & resume banner -- Persist active batch across admin routes and reloads.
- [ ] `frontend/src/knowledge.js`, `frontend/src/app.js`, `frontend/index.html`, `frontend/src/knowledge-batch.css`, `frontend/src/app.css` -- Integrate dialog, dock, logout/401 cleanup, and responsive styles -- Complete end-to-end UI wiring.
- [ ] `backend/knowledge/tests/test_preflight.py`, `backend/tests/knowledge-admin.test.mjs`, `frontend/tests/knowledge-batch.test.mjs` -- Unit & integration tests covering I/O matrix, ACL isolation, ZIP edge cases, IndexedDB resume/cleanup, and dock lifecycle -- Verify all invariants.

**Acceptance Criteria:**
- Given an admin in `#knowledge`, when selecting or dropping a folder or `.zip` with nested & empty subdirectories, then preview displays the full target folder tree under the current directory before any network write occurs.
- Given a batch containing workspace duplicates, intra-batch duplicates, and same-folder filename conflicts, when preview loads, then duplicates are listed with existing locations and disabled, while manageable filename conflicts are unchecked by default and replace via `PUT` only when checked.
- Given a running batch, when navigating to another admin page or reloading the browser, then progress continues in the bottom-right dock across routes and offers one-click resume from IndexedDB after reload without re-selecting files; logging out or discarding immediately clears IndexedDB.

## Implementation Notes

- 2026-12-03: Added the read-only preview entry and directory/ZIP drag-and-drop, target tree, duplicate/conflict states and opt-in replacement preview. Confirmation and execution remain pending; checklist stays at 6/11.
- 2026-12-03: Confirmed imports now recheck conflicts, create or reuse directories, and run two document workers. The dialog reports partial failures. Checklist 7/11. Stop, retry, progress dock, and IndexedDB recovery remain pending.
- 2026-12-03: Added stop for pending writes and retry for failures, with fresh approval-target checks and 401/403 dispatch guards. Browser acceptance passed. Checklist remains 7/11 with the global dock and IndexedDB recovery pending.

## Plan Change Log

## Review Triage Log

## Design Notes

- **Preflight contract (`POST /v1/documents/preflight`)**: Request `{ folder_id, visibility, items: [{ key, folder_path: string[], filename, digest }] }`. Response `{ existing_folders: string[][], matches: { [key]: { status: "duplicate" | "conflict" | "ok", existing_document?: { id, name, filename, folder_path, can_manage }, ambiguous?: boolean } } }`.
- **Zero-dependency ZIP**: Parse End-of-Central-Directory (EOCD) and Central Directory entries; reject compression methods other than 0 (store) and 8 (deflate), reject entries with `..` or absolute paths, decode names using UTF-8 when bit 11 is set else try strict UTF-8 then `TextDecoder('gb18030')`.
- **Concurrency & Idempotency**: Create folders shallow-to-deep (treat 409 as reuse by refetching/matching existing folder), then run 2 concurrent workers for document `POST`/`PUT`. On completion of any batch, notify active `#knowledge` view to refresh.

## Verification

**Commands:**
- `backend\knowledge\.venv\Scripts\python.exe -m pytest backend\knowledge\tests\test_preflight.py backend\knowledge\tests\test_folders.py` -- expected: all pass, exit 0
- `node --test backend/tests/knowledge-admin.test.mjs` -- expected: all pass, exit 0
- `npm --prefix frontend run build` -- expected: builds `frontend/dist` cleanly, exit 0
- `npm --prefix frontend test` -- expected: all frontend tests pass, exit 0
- `python scripts/check_agents.py` -- expected: exit 0

**Manual checks (if no CLI):**
- Real browser visual verification (desktop 1280px & mobile 390px) with screenshots saved to `tmp/kb-batch/`: preview modal with folder tree + empty subdir + duplicate + conflict items, active bottom-right dock across route switch, resume banner, and zero console errors.
