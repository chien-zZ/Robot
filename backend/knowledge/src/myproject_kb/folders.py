import sqlite3


def folder_ancestors(
    db: sqlite3.Connection, workspace: str, folder_ids: set[str]
) -> dict[str, list[dict]]:
    """在当前读快照中批量读取指定目录的祖先，按从顶层到直接父级的顺序排列。"""
    if not folder_ids:
        return {}
    placeholders = ", ".join("?" for _ in folder_ids)
    rows = db.execute(
        f"""
        WITH RECURSIVE ancestors(leaf, id, name, parent_id, depth) AS (
            SELECT id, id, name, parent_id, 0 FROM folders
            WHERE workspace = ? AND id IN ({placeholders})
            UNION ALL
            SELECT a.leaf, f.id, f.name, f.parent_id, a.depth + 1
            FROM folders f JOIN ancestors a ON a.parent_id = f.id
            WHERE f.workspace = ?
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
    db: sqlite3.Connection, workspace: str, rows: list[sqlite3.Row]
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
