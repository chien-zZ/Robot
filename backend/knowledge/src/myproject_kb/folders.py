
from fastapi import HTTPException

from .db import Connection, Row, check_revision, connect, write_transaction
from .http_contract import Caller


def folder_ancestors(
    db: Connection, workspace: str, folder_ids: set[str]
) -> dict[str, list[dict]]:
    """在当前读快照中批量读取指定目录的祖先，按从顶层到直接父级的顺序排列。"""
    if not folder_ids:
        return {}
    placeholders = ", ".join("%s" for _ in folder_ids)
    rows = db.execute(
        f"""
        WITH RECURSIVE ancestors(leaf, id, name, parent_id, depth) AS (
            SELECT id, id, name, parent_id, 0 FROM folders
            WHERE workspace = %s AND id IN ({placeholders})
            UNION ALL
            SELECT a.leaf, f.id, f.name, f.parent_id, a.depth + 1
            FROM folders f JOIN ancestors a ON a.parent_id = f.id
            WHERE f.workspace = %s
        )
        SELECT leaf, id, name, parent_id FROM ancestors ORDER BY leaf, depth DESC
        """,
        (workspace, *folder_ids, workspace),
    )
    paths: dict[str, list[dict]] = {}
    for row in rows:
        entry = dict(row)
        paths.setdefault(entry.pop("leaf"), []).append(entry)
    return paths


def attach_folder_paths(
    db: Connection, workspace: str, rows: list[Row]
) -> list[dict]:
    """只为已通过文档读权限检查的引用读取当前分类，同目录的片段共用路径。"""
    paths = folder_ancestors(
        db, workspace, {row["folder_id"] for row in rows if row["folder_id"] is not None}
    )
    names = {folder_id: [entry["name"] for entry in path] for folder_id, path in paths.items()}
    citations = []
    for row in rows:
        values = dict(row)
        folder_id = values.pop("folder_id")
        values["folder_path"] = [] if folder_id is None else names[folder_id]
        citations.append(values)
    return citations


def list_folders(path: str, caller: Caller) -> list[dict]:
    """返回工作区内所有文件夹，供目录选择器按层级渲染。"""
    with connect(path, readonly=True) as db:
        check_revision(db)
        rows = db.execute(
            "SELECT id, name, parent_id FROM folders WHERE workspace = %s ORDER BY name, id",
            (caller.workspace,),
        ).fetchall()
    return [dict(row) for row in rows]


def rename_folder(path: str, caller: Caller, folder_id: str, name: str) -> dict:
    """重命名目录，保持同一父目录下的名称唯一。"""
    with write_transaction(path) as db:
        row = db.execute(
            "SELECT id, name, parent_id FROM folders WHERE id = %s AND workspace = %s",
            (folder_id, caller.workspace),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Folder not found")
        if row["name"] != name and db.execute(
            "SELECT 1 FROM folders WHERE workspace = %s AND parent_id IS NOT DISTINCT FROM %s AND name = %s AND id != %s",
            (caller.workspace, row["parent_id"], name, folder_id),
        ).fetchone():
            raise HTTPException(409, "Folder name already exists in this location")
        db.execute(
            "UPDATE folders SET name = %s WHERE id = %s AND workspace = %s",
            (name, folder_id, caller.workspace),
        )
        return {"id": folder_id, "name": name, "parent_id": row["parent_id"]}


def folder_subtrees(db: Connection, workspace: str, roots: set[str]) -> list[Row]:
    """Read disjoint folder trees in parent-first order."""
    if not roots:
        return []
    return db.execute(
        """
        WITH RECURSIVE subtree(id, name, parent_id, depth) AS (
            SELECT id, name, parent_id, 0 FROM folders
            WHERE workspace = %s AND id = ANY(%s)
            UNION ALL
            SELECT f.id, f.name, f.parent_id, s.depth + 1
            FROM folders f JOIN subtree s ON f.parent_id = s.id
            WHERE f.workspace = %s
        )
        SELECT id, name, parent_id, depth FROM subtree ORDER BY depth ASC, name ASC, id ASC
        """,
        (workspace, list(roots), workspace),
    ).fetchall()


def folder_subtree(db: Connection, workspace: str, folder_id: str) -> list[Row]:
    rows = folder_subtrees(db, workspace, {folder_id})
    if not rows:
        raise HTTPException(404, "Folder not found")
    return rows


def remove_folder_nodes(db: Connection, workspace: str, folder_ids: list[str]) -> None:
    if folder_ids:
        db.execute("DELETE FROM folders WHERE workspace = %s AND id = ANY(%s)", (workspace, folder_ids))


def folder_delete_preview(path: str, caller: Caller, folder_id: str) -> dict:
    """汇总删除目录时会同步删除的子目录和文档清单，供二次确认弹窗展示。"""
    with connect(path, readonly=True) as db:
        check_revision(db)
        nodes = folder_subtree(db, caller.workspace, folder_id)
        root = dict(nodes[0])
        root.pop("depth", None)
        rel_paths: dict[str, list[str]] = {folder_id: []}
        subfolders = []
        for node in nodes[1:]:
            rel = [*rel_paths[node["parent_id"]], node["name"]]
            rel_paths[node["id"]] = rel
            subfolders.append({"id": node["id"], "name": node["name"], "path": rel})
        folder_ids = [node["id"] for node in nodes]
        placeholders = ", ".join("%s" for _ in folder_ids)
        docs = db.execute(
            f"""
            SELECT id, filename, display_name, folder_id, owner FROM documents
            WHERE workspace = %s AND folder_id IN ({placeholders})
            ORDER BY coalesce(display_name, filename), id
            """,
            (caller.workspace, *folder_ids),
        ).fetchall()
    documents = []
    blocked_count = 0
    for doc in docs:
        if doc["owner"] != caller.principal:
            blocked_count += 1
            continue
        documents.append({
            "id": doc["id"],
            "name": doc["display_name"] or doc["filename"],
            "filename": doc["filename"],
            "folder_path": rel_paths[doc["folder_id"]],
        })
    documents.sort(key=lambda item: (item["folder_path"], item["name"], item["id"]))
    return {
        "folder": root,
        "subfolder_count": len(subfolders),
        "document_count": len(documents) + blocked_count,
        "blocked_count": blocked_count,
        "subfolders": subfolders,
        "documents": documents,
    }


def delete_folder_tree(path: str, caller: Caller, folder_id: str, remove_doc) -> int:
    """在同一写事务中级联删除目录下的所有文档和子目录。"""
    with write_transaction(path) as db:
        nodes = folder_subtree(db, caller.workspace, folder_id)
        folder_ids = [node["id"] for node in nodes]
        placeholders = ", ".join("%s" for _ in folder_ids)
        docs = db.execute(
            f"SELECT id, owner FROM documents WHERE workspace = %s AND folder_id IN ({placeholders})",
            (caller.workspace, *folder_ids),
        ).fetchall()
        if any(doc["owner"] != caller.principal for doc in docs):
            raise HTTPException(403, "Folder contains documents owned by another user")
        for doc in docs:
            remove_doc(db, doc["id"])
        remove_folder_nodes(db, caller.workspace, folder_ids)
        return len(docs)
