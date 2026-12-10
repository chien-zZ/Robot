"""复用在库片段，为当前模型增量补建索引。"""


from .db import check_revision, connect, write_transaction
from .embedding import (
    BATCH_SIZE,
    EmbeddingClient,
    check_dimensions,
    store_vector,
    vector_dimensions,
)


def index_existing_document(path: str, embedding: EmbeddingClient, document_id: str) -> bool:
    """同内容重传只补当前模型的缺失索引。发送前调用方已确认能访问该文档。"""
    signature = embedding.signature
    with connect(path, readonly=True) as db:
        rows = db.execute(
            """
            SELECT c.id, c.text FROM chunks c WHERE c.document_id = %s AND NOT EXISTS (
                SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id = c.id AND e.signature = %s
            ) ORDER BY c.ordinal
            """,
            (document_id, signature),
        ).fetchall()
    vectors = embedding.vectors([row["text"] for row in rows])
    with write_transaction(path) as db:
        if not db.execute("SELECT 1 FROM documents WHERE id = %s", (document_id,)).fetchone():
            return False
        # 文档仍存在时片段不可变。每个重复上传请求的一批写入一起提交。
        if vectors:
            check_dimensions(db, signature, vector_dimensions(vectors[0]))
            for row, vector in zip(rows, vectors, strict=True):
                store_vector(db, row["id"], signature, vector)
    return True


def backfill_embeddings(path: str, embedding: EmbeddingClient) -> int:
    """按批提交，重试只读取缺失片段。"""
    signature = embedding.signature
    inserted = 0
    # 启动时确定上界，避免无模型的并发上传让此次批处理一直继续。
    with connect(path, readonly=True) as db:
        check_revision(db)
        ceiling = db.execute("SELECT coalesce(max(id), 0) AS ceiling FROM chunks").fetchone()["ceiling"]

    cursor = 0
    while cursor < ceiling:
        with connect(path, readonly=True) as db:
            rows = db.execute(
                """
                SELECT c.id, c.document_id, c.text FROM chunks c
                WHERE c.id > %s AND c.id <= %s
                  AND NOT EXISTS (
                    SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id = c.id AND e.signature = %s
                  )
                ORDER BY c.id LIMIT %s
                """,
                (cursor, ceiling, signature, BATCH_SIZE),
            ).fetchall()
        if not rows:
            break

        # 网络调用不占用 PostgreSQL 写锁。写回前确认原文档仍在。
        vectors = embedding.vectors([row["text"] for row in rows])
        with write_transaction(path) as db:
            check_dimensions(db, signature, vector_dimensions(vectors[0]))
            for row, vector in zip(rows, vectors, strict=True):
                exists = db.execute(
                    "SELECT 1 FROM chunks WHERE id = %s AND document_id = %s",
                    (row["id"], row["document_id"]),
                ).fetchone()
                if exists:
                    inserted += store_vector(db, row["id"], signature, vector)
        cursor = rows[-1]["id"]
    return inserted
