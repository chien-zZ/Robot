import json
import re
import sqlite3
import struct
from heapq import nlargest
from math import fsum, sqrt
from pathlib import Path

from .db import connect
from .embedding import EmbeddingClient, EmbeddingUnavailable, Vector, vector_dimensions
from .folders import attach_folder_paths
from .vector_v1 import features, terms

QUESTION_FILLER = re.compile(r"请问|是什么|是多少|有哪些|怎么办|如何|是否|多久|多少|什么|几天|吗$")

CITATION_FIELDS = """
    d.id AS document_id, d.filename, c.ordinal, c.page, c.line_start, c.line_end, c.text,
    d.folder_id, c.section_path
"""
VISIBLE = "d.workspace = ? AND (d.visibility = 'workspace' OR d.owner = ?)"
LIMIT = 5
RRF_OFFSET = 60
DENSE_MIN_COSINE = 0.65


class ChunkNotFound(Exception):
    """目标片段不存在或对当前调用者不可见。"""


def document_scope(
    acl: tuple[str, str],
    document_id: str | None,
    folder_id: str | None,
    chunk_ordinal: int | None = None,
) -> tuple[str, tuple[str | int, ...]]:
    """按工作区、文档读权限及指定范围筛选。root 表示没有父目录的文档。"""
    if chunk_ordinal is not None:
        if document_id is None or folder_id is not None:
            raise ValueError("Chunk scope requires a document")
        return VISIBLE + " AND d.id = ? AND c.ordinal = ?", (*acl, document_id, chunk_ordinal)
    if document_id is not None:
        return VISIBLE + " AND d.id = ?", (*acl, document_id)
    if folder_id == "root":
        return VISIBLE + " AND d.folder_id IS NULL", acl
    if folder_id is not None:
        return VISIBLE + " AND d.folder_id = ?", (*acl, folder_id)
    return VISIBLE, acl


def retrieve(
    path: Path,
    acl: tuple[str, str],
    question: str,
    embedding: EmbeddingClient | None = None,
    document_id: str | None = None,
    folder_id: str | None = None,
    chunk_ordinal: int | None = None,
) -> list[dict]:
    """仅可见片段已有索引时发送问题，外部请求期间不保留 SQLite 读事务。"""
    visible, params = document_scope(acl, document_id, folder_id, chunk_ordinal)

    def require_chunk(db: sqlite3.Connection) -> None:
        """区分有效片段缺少依据与片段不可访问，并避免绑定超出 SQLite 范围的整数。"""
        if chunk_ordinal is None:
            return
        if (
            chunk_ordinal > (1 << 63) - 1
            or db.execute(
                f"SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id WHERE {visible}",
                params,
            ).fetchone()
            is None
        ):
            raise ChunkNotFound

    dense_query = None
    if embedding is not None:
        signature = embedding.signature
        with connect(path, readonly=True) as db:
            db.execute("BEGIN")
            require_chunk(db)
            indexed = db.execute(
                f"""
                SELECT 1 FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id
                JOIN documents d ON d.id = c.document_id
                WHERE {visible} AND e.signature = ? LIMIT 1
                """,
                (*params, signature),
            ).fetchone()
        if indexed:
            dense_query = (signature, embedding.vectors([question], timeout=4)[0])
    with connect(path, readonly=True) as db:
        db.execute("BEGIN")
        require_chunk(db)
        rows = evidence(db, acl, question, dense_query, document_id, folder_id, chunk_ordinal)
        return attach_folder_paths(db, acl[0], rows)


def dense_candidates(
    db: sqlite3.Connection,
    visible: str,
    params: tuple[str | int, ...],
    signature: str,
    query: Vector,
) -> list[sqlite3.Row]:
    """只将同一模型的可读向量送去比较，返回候选时只保留引用字段。"""
    dimensions = vector_dimensions(query)
    decode = struct.Struct(f"<{dimensions}f")
    query_values = decode.unpack(query)
    rows = db.execute(
        f"""
        SELECT c.id AS chunk_id, e.dimensions, e.vector
        FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id
        JOIN documents d ON d.id = c.document_id
        WHERE {visible} AND e.signature = ?
        """,
        (*params, signature),
    )

    def candidates():
        for row in rows:
            if row["dimensions"] != dimensions:
                raise EmbeddingUnavailable("Embedding model changed dimensions")
            vector = decode.unpack(row["vector"])
            cosine = fsum(left * right for left, right in zip(query_values, vector, strict=True))
            if cosine >= DENSE_MIN_COSINE:
                yield cosine, -row["chunk_id"]

    return [
        db.execute(
            f"""
            SELECT c.id AS chunk_id, {CITATION_FIELDS}
            FROM chunks c JOIN documents d ON d.id = c.document_id
            WHERE c.id = ? AND {visible}
            """,
            (-negative_id, *params),
        ).fetchone()
        for _, negative_id in nlargest(LIMIT, candidates())
    ]


def evidence(
    db: sqlite3.Connection,
    acl: tuple[str, str],
    question: str,
    dense_query: tuple[str, Vector] | None = None,
    document_id: str | None = None,
    folder_id: str | None = None,
    chunk_ordinal: int | None = None,
) -> list[sqlite3.Row]:
    """在同一次读事务中按授权范围合并关键词、规则向量和模型向量的结果。"""
    visible, params = document_scope(acl, document_id, folder_id, chunk_ordinal)
    dense = dense_candidates(db, visible, params, *dense_query) if dense_query else []
    query = QUESTION_FILLER.sub(" ", question)
    keys = set(terms(query))
    if not keys or len(keys) > 64:
        return dense
    match = " AND ".join(f'"{key}"' for key in sorted(keys))
    exact = db.execute(
        f"""
        SELECT c.id AS chunk_id, {CITATION_FIELDS}
        FROM chunk_index JOIN chunks c ON c.id = chunk_index.rowid
        JOIN documents d ON d.id = c.document_id
        WHERE {visible} AND chunk_index MATCH ?
        ORDER BY length(c.text), c.id
        LIMIT ?
        """,
        (*params, match, LIMIT),
    ).fetchall()

    query_features = features(query)
    visible_vectors = db.execute(
        f"""
        SELECT c.id AS chunk_id, v.features, {CITATION_FIELDS}
        FROM documents d JOIN chunks c ON c.document_id = d.id
        JOIN chunk_vectors v ON v.chunk_id = c.id
        WHERE {visible}
        """,
        params,
    )

    def candidates():
        for row in visible_vectors:
            stored = set(json.loads(row["features"]))
            # A shared topic alone cannot qualify as evidence.
            if query_features <= stored:
                cosine = sqrt(len(query_features) / len(stored))
                yield cosine, -row["chunk_id"], row

    vectors = [row for _, _, row in nlargest(LIMIT, candidates())]
    scores: dict[int, float] = {}
    rows: dict[int, sqlite3.Row] = {}
    for weight, ranked in ((2, exact), (1, vectors), (1, dense)):
        for rank, row in enumerate(ranked, 1):
            chunk_id = row["chunk_id"]
            scores[chunk_id] = scores.get(chunk_id, 0.0) + weight / (RRF_OFFSET + rank)
            rows.setdefault(chunk_id, row)

    return [
        rows[chunk_id] for chunk_id in sorted(scores, key=lambda key: (-scores[key], key))[:LIMIT]
    ]
