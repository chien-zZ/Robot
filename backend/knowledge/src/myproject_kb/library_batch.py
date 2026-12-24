import hashlib
import hmac
import json
from dataclasses import dataclass

from fastapi import HTTPException

from .agent_trace import enqueue_trace_cleanup
from .db import Connection, Row, check_revision, connect, write_transaction
from .documents import remove_documents, require_folder
from .folders import folder_ancestors, folder_subtrees, remove_folder_nodes
from .http_contract import BatchDelete, BatchItem, BatchMove, BatchSelection, Caller


@dataclass
class Selection:
    folders: list[Row]
    documents: list[Row]
    roots: set[str]
    paths: dict[str, list[dict]]


def read_selection(db: Connection, caller: Caller, items: list[BatchItem]) -> Selection:
    folder_ids = {item.id for item in items if item.kind == "folder"}
    document_ids = [item.id for item in items if item.kind == "document"]
    parents = {item.parent_id for item in items if item.parent_id is not None}
    paths = folder_ancestors(db, caller.workspace, folder_ids | parents)
    roots = {
        folder_id for folder_id in folder_ids
        if not any(node["id"] in folder_ids for node in paths.get(folder_id, [])[:-1])
    }
    folders = folder_subtrees(db, caller.workspace, roots)
    documents = db.execute(
        """
        SELECT id, filename, coalesce(nullif(display_name, ''), filename) AS name, folder_id, owner, visibility
        FROM documents WHERE workspace = %s AND (
            folder_id = ANY(%s) OR (id = ANY(%s) AND (visibility = 'workspace' OR owner = %s))
        ) ORDER BY id
        """,
        (caller.workspace, [row["id"] for row in folders], document_ids, caller.principal),
    ).fetchall()
    if any(row["owner"] != caller.principal for row in documents):
        raise HTTPException(403, "Library selection contains documents you cannot manage")
    locations = {("folder", row["id"]): row["parent_id"] for row in folders}
    locations.update({("document", row["id"]): row["folder_id"] for row in documents})
    for item in items:
        key = (item.kind, item.id)
        if key not in locations or locations[key] != item.parent_id:
            raise HTTPException(409, "Library selection has changed")
    return Selection(folders, documents, roots, paths)


def check_destination_names(db: Connection, caller: Caller, target: str | None, folders: list[Row], docs: list[Row]) -> None:
    folder_names = [row["name"] for row in folders]
    doc_names = [row["name"] for row in docs]
    conflict = len(set(folder_names)) != len(folder_names) or len(set(doc_names)) != len(doc_names)
    if conflict or db.execute(
        """
        SELECT 1 FROM folders WHERE workspace = %s AND parent_id IS NOT DISTINCT FROM %s AND name = ANY(%s)
        UNION ALL
        SELECT 1 FROM documents WHERE workspace = %s AND folder_id IS NOT DISTINCT FROM %s
            AND (visibility = 'workspace' OR owner = %s) AND coalesce(nullif(display_name, ''), filename) = ANY(%s)
        LIMIT 1
        """,
        (caller.workspace, target, folder_names, caller.workspace, target, caller.principal, doc_names),
    ).fetchone():
        raise HTTPException(409, "Library destination contains a conflicting name")


def move_selection(path: str, caller: Caller, payload: BatchMove) -> tuple[dict, bool]:
    target = payload.target_folder_id
    with write_transaction(path) as db:
        selection = read_selection(db, caller, payload.items)
        affected_folders = {row["id"] for row in selection.folders}
        if target in affected_folders:
            raise HTTPException(409, "Cannot move a folder into itself or a descendant")
        require_folder(db, caller, target)
        folders = [row for row in selection.folders if row["id"] in selection.roots and row["parent_id"] != target]
        docs = [row for row in selection.documents if row["folder_id"] not in affected_folders and row["folder_id"] != target]
        if folders or docs:
            check_destination_names(db, caller, target, folders, docs)
        if folders:
            db.execute("UPDATE folders SET parent_id = %s WHERE workspace = %s AND id = ANY(%s)",
                       (target, caller.workspace, [row["id"] for row in folders]))
        if docs:
            db.execute("UPDATE documents SET folder_id = %s WHERE workspace = %s AND id = ANY(%s)",
                       (target, caller.workspace, [row["id"] for row in docs]))
        moved_folders = {row["id"] for row in folders}
        for row in selection.folders:
            if row["parent_id"] in moved_folders:
                moved_folders.add(row["id"])
        cleanup = bool(docs) or any(row["folder_id"] in moved_folders for row in selection.documents)
        if cleanup:
            enqueue_trace_cleanup(db)
    return {"moved_count": len(folders) + len(docs)}, cleanup


def snapshot_token(caller: Caller, items: list[BatchItem], selection: Selection) -> str:
    roots = sorted((item.kind, item.id, item.parent_id) for item in items)
    snapshot = [caller.acl, roots, selection.paths, selection.folders, selection.documents]
    return hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()


def impact_counts(selection: Selection) -> dict:
    return {"folder_count": len(selection.folders), "document_count": len(selection.documents)}


def preview_delete(path: str, caller: Caller, payload: BatchSelection) -> tuple[dict, bool]:
    with connect(path, readonly=True) as db:
        check_revision(db)
        selection = read_selection(db, caller, payload.items)
    paths = {folder_id: [node["name"] for node in nodes] for folder_id, nodes in selection.paths.items()}
    folders = []
    for row in selection.folders:
        parent_path = paths.get(row["parent_id"], [])
        paths[row["id"]] = [*parent_path, row["name"]]
        folders.append({"id": row["id"], "name": row["name"], "parent_id": row["parent_id"], "folder_path": parent_path})
    documents = [
        {"id": row["id"], "name": row["name"], "filename": row["filename"],
         "folder_id": row["folder_id"], "folder_path": paths.get(row["folder_id"], [])}
        for row in selection.documents
    ]
    return {
        "token": snapshot_token(caller, payload.items, selection), **impact_counts(selection),
        "folders": folders, "documents": documents,
    }, False


def delete_selection(path: str, caller: Caller, payload: BatchDelete) -> tuple[dict, bool]:
    with write_transaction(path) as db:
        selection = read_selection(db, caller, payload.items)
        if not hmac.compare_digest(payload.token, snapshot_token(caller, payload.items, selection)):
            raise HTTPException(409, "Library delete preview has changed")
        remove_documents(db, [row["id"] for row in selection.documents])
        remove_folder_nodes(db, caller.workspace, [row["id"] for row in selection.folders])
    return impact_counts(selection), bool(selection.documents)
