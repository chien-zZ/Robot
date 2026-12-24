import json
import re
from heapq import nlargest
from math import sqrt

from .db import Connection, Row, connect
from .embedding import EmbeddingClient, Vector, vector_dimensions, vector_literal
from .folders import attach_folder_paths
from .passages import ORG_DOC, ORG_QUERY, Query, excerpt, prepare, quantities
from .vector_v1 import features, terms

QUESTION_FILLER = re.compile(r"请问|是什么|是多少|有哪些|怎么办|如何|是否|多久|多少|什么|几天|吗$")

CITATION_FIELDS = """
    d.id AS document_id, d.filename, c.ordinal, c.page, c.line_start, c.line_end, c.text,
    d.folder_id, c.section_path
"""
VISIBLE = "d.workspace = %s AND (d.visibility = 'workspace' OR d.owner = %s)"
LIMIT = 5
CANDIDATE_LIMIT = 10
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
        return VISIBLE + " AND d.id = %s AND c.ordinal = %s", (*acl, document_id, chunk_ordinal)
    if document_id is not None:
        return VISIBLE + " AND d.id = %s", (*acl, document_id)
    if folder_id == "root":
        return VISIBLE + " AND d.folder_id IS NULL", acl
    if folder_id is not None:
        return VISIBLE + " AND d.folder_id = %s", (*acl, folder_id)
    return VISIBLE, acl


def question_scope(visible, params, question):
    if ORG_QUERY.search(question):
        visible += " AND EXISTS (SELECT 1 FROM chunks own WHERE own.document_id = d.id AND own.text ~ %s)"
        params = (*params, ORG_DOC)
    return visible, params


def require_chunk(db: Connection, visible, params, ordinal: int | None) -> None:
    """Distinguish a missing or unreadable fragment from an evidence refusal."""
    if ordinal is not None and (
        ordinal > (1 << 63) - 1
        or db.execute(
            f"SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id WHERE {visible}", params
        ).fetchone() is None
    ):
        raise ChunkNotFound


def retrieve(
    path: str,
    acl: tuple[str, str],
    question: str,
    embedding: EmbeddingClient | None = None,
    document_id: str | None = None,
    folder_id: str | None = None,
    chunk_ordinal: int | None = None,
    *,
    extract: bool = False,
    ranked: bool = False,
    scope_question: str | None = None,
) -> list[dict]:
    """仅可见片段已有索引时发送问题，外部请求期间不保留 PostgreSQL 读事务。"""
    visible, params = document_scope(acl, document_id, folder_id, chunk_ordinal)
    eligible, eligible_params = question_scope(visible, params, scope_question or question)
    dense_query = None
    if embedding is not None:
        signature = embedding.signature
        with connect(path, readonly=True) as db:
            require_chunk(db, visible, params, chunk_ordinal)
            focus = prepare(question)
            if not ranked and (focus.years or focus.quantities or focus.required_unit == "money"):
                local = evidence(db, acl, question, document_id=document_id, folder_id=folder_id, chunk_ordinal=chunk_ordinal)
                return attach_folder_paths(db, acl[0], local)
            indexed = db.execute(
                f"""
                SELECT 1 FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id
                JOIN documents d ON d.id = c.document_id
                WHERE {eligible} AND e.signature = %s LIMIT 1
                """,
                (*eligible_params, signature),
            ).fetchone()
        if indexed:
            dense_query = (signature, embedding.vectors([question], timeout=4)[0])
    with connect(path, readonly=True) as db:
        require_chunk(db, visible, params, chunk_ordinal)
        rows = (
            ranked_candidates(db, eligible, eligible_params, question, dense_query, chunk_ordinal)
            if ranked else evidence(db, acl, question, dense_query, document_id, folder_id, chunk_ordinal, extract=extract)
        )
        return attach_folder_paths(db, acl[0], rows)


def dense_candidates(
    db: Connection,
    visible: str,
    params: tuple[str | int, ...],
    signature: str,
    query: Vector,
    limit: int = LIMIT,
) -> list[Row]:
    """只将同一模型的可读向量送去比较，返回候选时只保留引用字段。"""
    return db.execute(
        f"""
        WITH eligible AS MATERIALIZED (
            SELECT c.id AS chunk_id, {CITATION_FIELDS}, e.vector
            FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id
            JOIN documents d ON d.id = c.document_id
            WHERE {visible} AND e.signature = %s AND e.dimensions = %s
        ), scored AS (
            SELECT eligible.*, vector <=> %s::vector AS distance FROM eligible
        )
        SELECT chunk_id, document_id, filename, ordinal, page, line_start, line_end, text, folder_id, section_path
        FROM scored WHERE distance <= %s ORDER BY distance, chunk_id LIMIT %s
        """,
        (*params, signature, vector_dimensions(query), vector_literal(query), 1 - DENSE_MIN_COSINE, limit),
    ).fetchall()


def evidence(
    db: Connection,
    acl: tuple[str, str],
    question: str,
    dense_query: tuple[str, Vector] | None = None,
    document_id: str | None = None,
    folder_id: str | None = None,
    chunk_ordinal: int | None = None,
    *,
    extract: bool = False,
) -> list[Row]:
    """在同一次读事务中按授权范围合并关键词、规则向量和模型向量的结果。"""
    visible, params = document_scope(acl, document_id, folder_id, chunk_ordinal)
    visible, params = question_scope(visible, params, question)
    dense = dense_candidates(db, visible, params, *dense_query) if dense_query else []
    query = QUESTION_FILLER.sub(" ", question)
    keys = set(terms(query))
    if not keys or len(keys) > 64:
        return dense
    focus = prepare(question)
    if extract or focus.years or focus.quantities or focus.required_unit == "money":
        return ranked_passages(db, visible, params, focus)
    exact = db.execute(
        f"""
        SELECT c.id AS chunk_id, {CITATION_FIELDS}
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
        WHERE {visible} AND c.terms @> %s::text[]
        ORDER BY length(c.text), c.id
        LIMIT %s
        """,
        (*params, sorted(keys), LIMIT),
    ).fetchall()

    vectors = sparse_candidates(db, visible, params, query, LIMIT, exact=True)
    if not (exact or vectors or dense):
        return ranked_passages(db, visible, params, focus)
    return fuse(LIMIT, (2, exact), (1, vectors), (1, dense))


def sparse_candidates(db, visible, params, query, limit, *, exact=False):
    query_features = features(query)
    if not query_features:
        return []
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
            overlap = len(query_features & stored)
            if overlap and (not exact or overlap == len(query_features)):
                cosine = overlap / sqrt(len(query_features) * len(stored))
                yield cosine, -row["chunk_id"], row

    return [row for _, _, row in nlargest(limit, candidates())]


def fuse(limit, *rankings):
    scores: dict[int, float] = {}
    rows: dict[int, Row] = {}
    for weight, ranked in rankings:
        for rank, row in enumerate(ranked, 1):
            chunk_id = row["chunk_id"]
            scores[chunk_id] = scores.get(chunk_id, 0.0) + weight / (RRF_OFFSET + rank)
            rows.setdefault(chunk_id, row)

    return [
        rows[chunk_id] for chunk_id in sorted(scores, key=lambda key: (-scores[key], key))[:limit]
    ]


def lexical_candidates(db, visible, params, keys, limit, *, literal_keys=()) -> list[Row]:
    if not keys:
        return []
    keys = sorted(keys)
    return db.execute(
        f"""
        SELECT c.id AS chunk_id, {CITATION_FIELDS},
               (SELECT split_part(first.text, E'\\n', 1) FROM chunks first
                WHERE first.document_id = d.id AND first.ordinal = 1) AS title_line
        FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE {visible} AND c.terms && %s::text[]
        ORDER BY (c.terms && %s::text[]) DESC,
                 (SELECT count(*) FROM unnest(%s::text[]) key WHERE key = ANY(c.terms)) DESC, c.id
        LIMIT %s
        """,
        (*params, keys, sorted(literal_keys), keys, limit),
    ).fetchall()


def ranked_candidates(db, visible, params, question, dense_query, chunk_ordinal):
    query = QUESTION_FILLER.sub(" ", question)
    if chunk_ordinal is not None:
        return db.execute(
            f"""SELECT c.id AS chunk_id, {CITATION_FIELDS} FROM chunks c
                JOIN documents d ON d.id = c.document_id WHERE {visible}""",
            params,
        ).fetchall()
    limit = CANDIDATE_LIMIT
    literal_keys = set(terms(query))
    keys = prepare(question).indexed or literal_keys
    lexical = lexical_candidates(db, visible, params, keys, limit, literal_keys=literal_keys & keys)
    for row in lexical:
        row.pop("title_line")
    sparse = sparse_candidates(db, visible, params, query, limit)
    dense = dense_candidates(db, visible, params, *dense_query, limit) if dense_query else []
    return fuse(limit, (3, lexical), (1, sparse), (2, dense))


def ranked_passages(db: Connection, visible: str, params: tuple, query: Query) -> list[Row]:
    """Find bounded indexed candidates and accept a passage covering the question."""
    if not query.groups or len(query.indexed) > 128:
        return []
    candidates = lexical_candidates(db, visible, params, query.indexed, 160)
    matches = []
    for row in candidates:
        if hit := excerpt(row, query):
            score, start, end = hit
            row.pop("title_line")
            matches.append((score, {**row, "support": (start, end)}))
    matches.sort(key=lambda hit: -hit[0])
    if not matches:
        return []
    score, best = matches[0]
    if query.required_unit or query.years:
        values = passage_quantities(best)
        for other_score, other in matches[1:]:
            if other_score < score - 0.04:
                break
            if passage_quantities(other) != values:
                return []
    return [best]


def passage_quantities(row: Row) -> set[str]:
    start, end = row["support"]
    return set(quantities(row["text"][start:end]))
