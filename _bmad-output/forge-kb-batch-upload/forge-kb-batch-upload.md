---
idea: "Batch file upload in the knowledge base admin (multiple files / folders / ZIP archives + preview and confirm + resumable upload)"
goal: "Refine a batch upload plan on top of the existing knowledge base architecture in d:\\Robot, ready for implementation"
status: hardened
---

## Locked
- **Entry points and scope**: multi-select files, local folders (Chromium prefers `showDirectoryPicker` to keep empty directories, falling back to `webkitdirectory`), drag-and-drop of folders or files, and `.zip` archives (lightweight client-side extraction, Windows GBK file names supported, path traversal rejected; nested `.zip` files are skipped, not recursed).
- **Limits and filters**: at most 200 files per batch, ZIP up to 100 MB; per-file limits stay `.md` ≤ 4MB and `.txt/.docx/.pdf` ≤ 2MB. Automatically filter `__MACOSX/`, `.DS_Store`, `Thumbs.db`, `~$*` and hidden system files.
- **Folder structure and empty folders**: by default the top-level folder is mounted under the current directory, and every empty subfolder is kept and created. The preview MUST show the complete target tree after import, labelled `新建` (new) / `空目录` (empty folder) / `复用已有` (reuse existing).
- **Preview, confirm and strict dedup**:
  - Keep the repository-wide SHA-256 uniqueness invariant (**zero database migrations, zero new tables**).
  - The backend adds only one ACL-protected read-only preflight endpoint, `POST /v1/documents/preflight` (at most 200 entries per call, filtered strictly by `workspace + visibility + owner`, never leaking other users' private documents).
  - Files whose content duplicates an existing document are listed one by one with the existing location and cannot be force-uploaded (skipped on import). Duplicates inside the same batch keep the first copy and skip the rest.
- **Same name, different content in the same folder**: shown separately in the preview and skipped by default (to prevent accidental overwrite). The user may tick 「覆盖替换」 (overwrite) per item, which reuses `PUT /v1/documents/{id}`. Without manage permission, or when the folder already has several documents with that name, replacement is not offered and the item is skipped.
- **Global dock + IndexedDB batch resume (mode 3 + mode 2)**:
  - The upload executor lives at the admin console's global layer. After confirmation it collapses into a bottom-right progress dock (controlled concurrency of 2–3). Navigating between pages does not interrupt it. It supports 「停止剩余」 (stop remaining) and, after completion, 「仅重试失败项」 (retry failed only).
  - An unfinished batch (folders still to create + remaining file binaries) is stored in browser IndexedDB and each item is removed once it succeeds. After a network loss, refresh or reopen, the user is offered one-click resume or discard without re-selecting files.
  - **Security and degradation**: IndexedDB is cleared immediately on logout or discard; unfinished batches expire after 24 hours. In private browsing or on `QuotaExceededError`, execution falls back to memory only with a light notice.

## Rejected
- **Cloud storage in this round**: not done for cost reasons.
- **Allowing physical duplicates across folders**: doubles storage and embedding cost, crowds global Top-K retrieval with duplicate citations, and leaves stale ghost copies after later revisions.
- **`.rar` / `.7z` support**: dependencies too heavy; only `.zip` is kept.
- **Byte-chunk resume (tus) and a server-side background job queue**: with files ≤ 4MB and batches ≤ 100MB, chunking and a heavy server job system are over-engineering.

## Weak points
- IndexedDB resume works only in the same browser on the same machine (another device or private mode cannot resume; the user drags files in again and relies on repository-wide dedup).
- In non-Chromium browsers, picking a folder through the button uses `<input webkitdirectory>` and loses purely empty subfolders (drag-and-drop of folders and ZIP archives keep them in every browser).
