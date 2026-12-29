import hashlib
import json
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

from .agent_trace import enqueue_trace_cleanup
from .db import Connection, Row, check_revision, connect, write_transaction
from .embedding import (
    EmbeddingClient,
    Vector,
    check_dimensions,
    store_vector,
    vector_dimensions,
)
from .embedding_backfill import index_existing_document
from .folders import attach_folder_paths, folder_ancestors
from .parsing import SUPPORTED, Chunk, parse
from .search import CITATION_FIELDS, VISIBLE
from .vector_v1 import encode, terms
from .http_contract import (
    CHUNK_PAGE_SIZE,
    CHUNK_CURSOR,
    Visibility,
    PreflightRequest,
    valid_name,
    Caller,
)


def find_duplicate(db: Connection, scope: tuple[str, ...]) -> Row | None:
    return db.execute(
        """
        SELECT id, filename, folder_id FROM documents
        WHERE workspace = %s AND visibility = %s AND acl_scope = %s AND digest = %s
        """,
        scope,
    ).fetchone()


def display_name(name: str) -> str:
    if not valid_name(name):
        raise HTTPException(422, "Invalid name")
    return name.strip()


def valid_file_type(filename: str) -> None:
    if not valid_name(filename):
        raise HTTPException(422, "Invalid filename")
    if Path(filename).suffix.lower() not in SUPPORTED:
        raise HTTPException(415, "Unsupported document type")


def require_writer(caller: Caller) -> None:
    if caller.role != "writer":
        raise HTTPException(403, "Writer role required")


def require_folder(db: Connection, caller: Caller, folder_id: str | None) -> None:
    if (
        folder_id is not None
        and not db.execute(
            "SELECT 1 FROM folders WHERE id = %s AND workspace = %s", (folder_id, caller.workspace)
        ).fetchone()
    ):
        raise HTTPException(404, "Folder not found")


def owned_document(db: Connection, caller: Caller, document_id: str) -> Row:
    row = db.execute(
        """SELECT id, folder_id, filename, display_name, visibility, acl_scope, digest, owner
           FROM documents WHERE id = %s AND workspace = %s AND owner = %s""",
        (document_id, *caller.acl),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Document not found")
    return row


def library_document(row: Row, caller: Caller) -> dict:
    return {
        "id": row["id"],
        "name": row["display_name"] or row["filename"],
        "filename": row["filename"],
        "folder_id": row["folder_id"],
        "visibility": row["visibility"],
        "can_manage": caller.role == "writer" and row["owner"] == caller.principal,
    }


def browse_library(path: str, caller: Caller, folder_id: str | None) -> dict:
    """在同一读快照中返回目录路径和经过文档 ACL 过滤的当前层。"""
    with connect(path, readonly=True) as db:
        check_revision(db)
        require_folder(db, caller, folder_id)
        breadcrumbs = (
            folder_ancestors(db, caller.workspace, {folder_id})[folder_id] if folder_id else []
        )
        folders = db.execute(
            """SELECT id, name, parent_id FROM folders
               WHERE workspace = %s AND parent_id IS NOT DISTINCT FROM %s ORDER BY name, id""",
            (caller.workspace, folder_id),
        ).fetchall()
        documents = db.execute(
            """SELECT id, filename, display_name, folder_id, visibility, owner FROM documents
               WHERE workspace = %s AND folder_id IS NOT DISTINCT FROM %s AND (visibility = 'workspace' OR owner = %s)
               ORDER BY coalesce(display_name, filename), id""",
            (caller.workspace, folder_id, caller.principal),
        ).fetchall()
    return {
        "breadcrumbs": breadcrumbs,
        "folders": [dict(row) for row in folders],
        "documents": [library_document(row, caller) for row in documents],
        "can_write": caller.role == "writer",
    }


def indexed_result(db: Connection, document_id: str, duplicate: bool) -> dict:
    count = db.execute(
        "SELECT COUNT(*) AS total FROM chunks WHERE document_id = %s", (document_id,)
    ).fetchone()["total"]
    return {"id": document_id, "status": "indexed", "duplicate": duplicate, "chunk_count": count}


def duplicate_upload(
    db: Connection,
    scope: tuple[str, ...],
    folder_id: str | None,
    unchecked_filename: str | None = None,
) -> dict | None:
    existing = find_duplicate(db, scope)
    if existing is None:
        return None
    # 同一份内容仍可去重。Markdown 或扩展名变化时，先检查本次格式的限制。
    if unchecked_filename is not None:
        suffix = Path(unchecked_filename).suffix.lower()
        if suffix == ".md" or suffix != Path(existing["filename"]).suffix.lower():
            return None
    if existing["folder_id"] != folder_id:
        raise HTTPException(409, "Same content already exists in another folder")
    return indexed_result(db, existing["id"], True)


def ingest(
    path: str,
    caller: Caller,
    filename: str,
    visibility: Visibility,
    data: bytes,
    folder_id: str | None = None,
    embedding: EmbeddingClient | None = None,
) -> dict:
    scope = (
        caller.workspace,
        visibility,
        caller.principal if visibility == "private" else "",
        hashlib.sha256(data).hexdigest(),
    )
    with connect(path, readonly=True) as db:
        check_revision(db)
        require_folder(db, caller, folder_id)
        duplicate = duplicate_upload(db, scope, folder_id, unchecked_filename=filename)
    if duplicate is not None:
        return finish_duplicate(path, duplicate, embedding)

    chunks = parse(filename, data)
    if embedding is not None:
        with connect(path, readonly=True) as db:
            duplicate = duplicate_upload(db, scope, folder_id)
        if duplicate is not None:
            return finish_duplicate(path, duplicate, embedding)
    vectors = prepare_vectors(embedding, chunks)
    with write_transaction(path) as db:
        # 解析在事务外完成，写锁内重新检查目录和重复内容。
        require_folder(db, caller, folder_id)
        duplicate = duplicate_upload(db, scope, folder_id)
        if duplicate is None:
            return insert_document(
                db, caller, filename, data, chunks, scope, folder_id, dense=vectors
            )
    return finish_duplicate(path, duplicate, embedding)


def finish_duplicate(path: str, result: dict, embedding: EmbeddingClient | None) -> dict:
    """同字节重新上传时沿用原文档 ID，可补齐当前模型缺失的索引。"""
    if embedding is not None and not index_existing_document(path, embedding, result["id"]):
        raise HTTPException(404, "Document not found")
    return result


def prepare_vectors(
    embedding: EmbeddingClient | None, chunks: list[Chunk]
) -> tuple[str, list[Vector]] | None:
    # 只发送本次解析出的正文，不发送文件名、权限声明或其他文档。
    if embedding is None:
        return None
    return embedding.signature, embedding.vectors([chunk.text for chunk in chunks])


def insert_document(
    db: Connection,
    caller: Caller,
    filename: str,
    data: bytes,
    chunks: list[Chunk],
    scope: tuple[str, ...],
    folder_id: str | None,
    name: str | None = None,
    dense: tuple[str, list[Vector]] | None = None,
) -> dict:
    """随原文件写入片段及索引，调用者持有同一个写事务。"""
    if dense is not None:
        signature, vectors = dense
        check_dimensions(db, signature, vector_dimensions(vectors[0]))
    document_id = uuid4().hex
    db.execute(
        """
        INSERT INTO documents (
            id, owner, filename, workspace, visibility, acl_scope, digest, original,
            folder_id, display_name
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (document_id, caller.principal, filename, *scope, data, folder_id, name),
    )
    for ordinal, chunk in enumerate(chunks, 1):
        result = db.execute(
            """
            INSERT INTO chunks (document_id, ordinal, page, line_start, line_end, text, section_path, terms)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s) RETURNING id
            """,
            (
                document_id,
                ordinal,
                chunk.page,
                chunk.line_start,
                chunk.line_end,
                chunk.text,
                json.dumps(chunk.section_path, ensure_ascii=False),
                sorted(set(terms(chunk.text))),
            ),
        )
        chunk_id = result.fetchone()["id"]
        db.execute(
            "INSERT INTO chunk_vectors (chunk_id, features) VALUES (%s, %s)",
            (chunk_id, encode(chunk.text)),
        )
        if dense is not None:
            store_vector(db, chunk_id, signature, vectors[ordinal - 1])
    return indexed_result(db, document_id, False)


def remove_document(db: Connection, document_id: str) -> None:
    """调用方先校验所有权，再在同一事务中删掉原文和索引。"""
    remove_documents(db, [document_id])


def remove_documents(db: Connection, document_ids: list[str]) -> None:
    if document_ids:
        db.execute("DELETE FROM documents WHERE id = ANY(%s)", (document_ids,))
        enqueue_trace_cleanup(db)


def insert_folder(path: str, caller: Caller, parent_id: str | None, name: str) -> dict:
    """目录在工作区内共享，同一父目录下的名称唯一。"""
    folder_id = uuid4().hex
    with write_transaction(path) as db:
        require_folder(db, caller, parent_id)
        if db.execute(
            "SELECT 1 FROM folders WHERE workspace = %s AND parent_id IS NOT DISTINCT FROM %s AND name = %s",
            (caller.workspace, parent_id, name),
        ).fetchone():
            raise HTTPException(409, "Folder name already exists in this location")
        db.execute(
            "INSERT INTO folders (id, workspace, parent_id, name) VALUES (%s, %s, %s, %s)",
            (folder_id, caller.workspace, parent_id, name),
        )
    return {"id": folder_id, "name": name, "parent_id": parent_id}


def replace_document(
    path: str,
    caller: Caller,
    document_id: str,
    filename: str,
    data: bytes,
    embedding: EmbeddingClient | None = None,
) -> dict:
    """新内容用新 ID，避免历史引用和方案指向替换后的原文。"""
    digest = hashlib.sha256(data).hexdigest()
    with connect(path, readonly=True) as db:
        check_revision(db)
        previous = owned_document(db, caller, document_id)
        suffix = Path(filename).suffix.lower()
        same_content = previous["digest"] == digest
        if same_content and suffix != ".md" and suffix == Path(previous["filename"]).suffix.lower():
            duplicate = indexed_result(db, document_id, True)
        else:
            duplicate = None
    if duplicate is not None:
        return finish_duplicate(path, duplicate, embedding)

    chunks = parse(filename, data)
    if same_content:
        with connect(path, readonly=True) as db:
            owned_document(db, caller, document_id)
            duplicate = indexed_result(db, document_id, True)
        return finish_duplicate(path, duplicate, embedding)

    # 已存在的同 ACL 内容冲突无需发送原文给模型，事务内仍需再校验一次。
    scope = (caller.workspace, previous["visibility"], previous["acl_scope"], digest)
    if embedding is not None:
        with connect(path, readonly=True) as db:
            if find_duplicate(db, scope):
                raise HTTPException(409, "Same content already exists")
    vectors = prepare_vectors(embedding, chunks)
    with write_transaction(path) as db:
        # 并发编辑位置或展示名称时，采用写锁内最新元数据。若已被删除或替换，返回 404。
        previous = owned_document(db, caller, document_id)
        scope = (caller.workspace, previous["visibility"], previous["acl_scope"], digest)
        if find_duplicate(db, scope):
            raise HTTPException(409, "Same content already exists")
        result = insert_document(
            db,
            caller,
            filename,
            data,
            chunks,
            scope,
            previous["folder_id"],
            previous["display_name"] or previous["filename"],
            vectors,
        )
        # 在删除原件前转移整条版本链。直接删除会级联移除所有关联。
        if db.execute("SELECT version_num FROM alembic_version").fetchone()["version_num"] >= "0025_knowledge_history":
            db.execute("UPDATE knowledge_replacements SET current_id=%s WHERE current_id=%s", (result["id"], document_id))
            db.execute("INSERT INTO knowledge_replacements(previous_id,current_id) VALUES (%s,%s)", (document_id, result["id"]))
        remove_document(db, document_id)
        return result


def citation(row: dict) -> dict:
    values = row.copy()
    values.pop("chunk_id", None)
    values.pop("features", None)
    values.pop("support", None)
    values.pop("folder_id", None)
    # 旧片段或没有标题的原文继续使用原来的引用格式。
    if section_path := json.loads(values.pop("section_path", "[]")):
        values["section_path"] = section_path
    document_id = values["document_id"]
    ordinal = values["ordinal"]
    base = f"/v1/documents/{document_id}"
    source_url = f"{base}/source"
    if values["page"] is not None:
        source_url += f"#page={values['page']}"
    return {**values, "url": f"{base}/chunks/{ordinal}", "source_url": source_url}


def visible_chunks(
    path: str,
    caller: Caller,
    document_id: str,
    ordinal: int | None,
    *,
    limit: int | None = None,
) -> list[dict]:
    """在同一读快照中检查文档权限，并按序读取所需的片段。"""
    with connect(path, readonly=True) as db:
        # 未指定条数时返回完整列表；预览只从数据库读取指定条数。
        rows = db.execute(
            f"""
            SELECT {CITATION_FIELDS}
            FROM documents d JOIN chunks c ON c.document_id = d.id
            WHERE d.id = %s AND {VISIBLE}
              AND (%s::bigint IS NULL OR c.ordinal = %s)
            ORDER BY c.ordinal
            LIMIT %s
            """,
            (document_id, *caller.acl, ordinal, ordinal, limit),
        ).fetchall()
        if not rows:
            raise HTTPException(404, "Document or chunk not found")
        # 整份文档可能包含数千片，调用方可通过单片详情获取分类而无需重复返回。
        if ordinal is None:
            return [citation(dict(row)) for row in rows]
        return [citation(row) for row in attach_folder_paths(db, caller.workspace, rows)]


def visible_chunk_page(path: str, caller: Caller, document_id: str, cursor: str | None) -> dict:
    """用文档 ID 固定内容版本，并在同一读快照中检查权限、读取下一批片段。"""
    with connect(path, readonly=True) as db:
        visible = db.execute(
            f"SELECT 1 FROM documents d WHERE d.id = %s AND {VISIBLE}",
            (document_id, *caller.acl),
        ).fetchone()
        if visible is None:
            raise HTTPException(
                404, "Document or chunk not found", headers={"Cache-Control": "no-store"}
            )
        after_ordinal = 0
        if cursor is not None:
            # 内容替换会分配新 ID，旧游标无法从新文档继续读取。
            position = CHUNK_CURSOR.fullmatch(cursor)
            if position is None or position[1] != document_id:
                raise HTTPException(422, "Invalid document chunk cursor")
            after_ordinal = int(position[2])

        rows = db.execute(
            f"""
            SELECT {CITATION_FIELDS}
            FROM documents d JOIN chunks c ON c.document_id = d.id
            WHERE d.id = %s AND c.ordinal > %s
            ORDER BY c.ordinal
            LIMIT %s
            """,
            (document_id, after_ordinal, CHUNK_PAGE_SIZE + 1),
        ).fetchall()
    page = rows[:CHUNK_PAGE_SIZE]
    return {
        "chunks": [citation(dict(row)) for row in page],
        "next_cursor": (
            f"{document_id}.{page[-1]['ordinal']}" if len(rows) > CHUNK_PAGE_SIZE else None
        ),
    }


def preflight_folders(db, workspace, parent):
    children = {}
    for row in db.execute("SELECT id, parent_id, name FROM folders WHERE workspace = %s ORDER BY name, id", (workspace,)):
        children.setdefault(row["parent_id"], []).append(row)
    targets = {(): parent}
    pending = [()]
    while pending:
        path = pending.pop()
        for child in children.get(targets[path], []):
            relative = (*path, child["name"])
            targets[relative] = child["id"]
            pending.append(relative)
    return targets


def preflight_batch(path: str, caller: Caller, payload: PreflightRequest) -> dict:
    matches = {}
    with connect(path, readonly=True) as db:
        check_revision(db)
        require_folder(db, caller, payload.folder_id)
        targets = preflight_folders(db, caller.workspace, payload.folder_id)
        scope = (caller.workspace, payload.visibility, caller.principal if payload.visibility == "private" else "")
        query = """SELECT id, filename, display_name, owner, folder_id, visibility FROM documents
                   WHERE workspace = %s AND visibility = %s AND acl_scope = %s AND (visibility = 'workspace' OR owner = %s)"""
        locations = {}
        for item in payload.items:
            valid_file_type(item.filename)
            rows = db.execute(query + " AND digest = %s", (*scope, caller.principal, item.digest.lower())).fetchall()
            status = "duplicate"
            directory = tuple(item.folder_path)
            if not rows and directory in targets:
                rows = db.execute(query + " AND folder_id IS NOT DISTINCT FROM %s AND filename = %s ORDER BY id LIMIT 2",
                                  (*scope, caller.principal, targets[directory], item.filename)).fetchall()
                status = "conflict"
            if not rows:
                matches[item.key] = {"status": "ok"}
                continue
            doc = library_document(rows[0], caller)
            locations[item.key] = doc.pop("folder_id")
            doc.pop("visibility")
            matches[item.key] = {"status": status, "existing_document": doc, "ambiguous": len(rows) > 1}
        ancestors = folder_ancestors(db, caller.workspace, set(locations.values()) - {None})
        for key, folder in locations.items():
            matches[key]["existing_document"]["folder_path"] = [node["name"] for node in ancestors.get(folder, [])]
    return {"existing_folders": [list(parts) for parts in targets if parts], "matches": matches}
