import json

import psycopg
from anyio import to_thread
from fastapi import HTTPException, Request
from psycopg.pq import TransactionStatus
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError

from .chat import ChatClient, ChatUnavailable
from .embedding import (
    EmbeddingClient,
    EmbeddingUnavailable,
)
from .policy_answers import answer_policy_question
from .search import CANDIDATE_LIMIT, ChunkNotFound, retrieve
from .workflow import TOOL_FAILURES, reference, visible_evidence
from .http_contract import (
    REFUSAL,
    Caller,
    Question,
    read_body,
)
from .documents import (
    citation,
)


class RankedEvidenceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=1, max_length=500, pattern=r"\S")
    scope_question: str = Field(min_length=1, max_length=500, pattern=r"\S")


class EvidenceReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    document_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    ordinal: int = Field(gt=0, le=999999999)
    fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")


class ValidateEvidenceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope_question: str = Field(min_length=1, max_length=500, pattern=r"\S")
    references: list[EvidenceReference] = Field(min_length=1, max_length=2 * CANDIDATE_LIMIT)


def refusal_answer(document_id, folder_id, chunk_ordinal, mode: str) -> dict:
    refusal_text = REFUSAL
    if folder_id is not None:
        refusal_text = "当前分类中未找到依据"
    elif chunk_ordinal is not None:
        refusal_text = "这段原文中未找到依据"
    elif document_id is not None:
        refusal_text = "这份文档中未找到依据"
    return {
        "answer": refusal_text,
        "refused": True,
        "citations": [],
        "answer_mode": mode,
    }


def generated_answer(result, current, mode: str) -> dict:
    # 按结论首次引用的顺序生成编号，定位始终取自数据库快照。
    numbers: dict[int, int] = {}
    lines = []
    for claim in result.claims:
        ids = dict.fromkeys(item.id for item in claim.evidence)
        markers = " ".join(f"[{numbers.setdefault(id_, len(numbers) + 1)}]" for id_ in ids)
        lines.append(f"{claim.text.strip()} {markers}")
    return {
        "answer": "\n\n".join(lines),
        "refused": False,
        "citations": [citation(current[id_ - 1]) for id_ in numbers],
        "answer_mode": mode,
    }


async def configured_models(load_models) -> tuple[EmbeddingClient | None, ChatClient | None]:
    embedding, chat = await to_thread.run_sync(load_models, "embedding", "chat")
    return EmbeddingClient.from_configuration(embedding), ChatClient.from_configuration(chat)


def cited_extract(body, sources):
    return {
        "answer": body, "refused": False, "answer_mode": "extractive",
        "citations": [citation(row) for row in sources], "answer_has_citation_markers": True,
    }


def supporting_excerpt(row):
    start, end = row["support"]
    text = row["text"]
    # JavaScript string offsets count UTF-16 code units. Python string indexes count code points.
    offset = len(text[:start].encode("utf-16-le")) // 2
    quoted = text[start:end]
    return {"text": quoted, "start": offset, "end": offset + len(quoted.encode("utf-16-le")) // 2}


async def answer(
    database,
    load_models,
    caller: Caller,
    question: str,
    document_id: str | None,
    folder_id: str | None,
    chunk_ordinal: int | None,
) -> dict:
    """只用当前权限下的检索结果，并在模型调用结束后再次检查资料是否有效。"""
    try:
        embedding, chat = await configured_models(load_models)
        mode = "generated" if chat is not None else "extractive"
        refusal = refusal_answer(document_id, folder_id, chunk_ordinal, mode)
        if chat is None:
            local = await to_thread.run_sync(
                answer_policy_question, database, caller.acl, question, document_id, folder_id, chunk_ordinal,
            )
            if local is not None:
                return cited_extract(*local)
        rows = await to_thread.run_sync(lambda: retrieve(
            database, caller.acl, question, embedding, document_id, folder_id, chunk_ordinal, ranked=chat is not None,
        ))
        if not rows:
            return refusal
        if "support" in rows[0]:
            excerpt = supporting_excerpt(rows[0])
            return cited_extract(f"{excerpt['text']} [1]", rows)
        if chat is None:
            return {
                "answer": "\n\n".join(row["text"] for row in rows),
                "refused": False,
                "citations": [citation(row) for row in rows],
                "answer_mode": mode,
            }
        result = await chat.answer(
            question,
            [row["text"] for row in rows],
            section_paths=[json.loads(row["section_path"]) for row in rows],
        )
        if result.refused and chunk_ordinal is None:
            return refusal
        # 不在网络调用期间持有读事务。即使某个片段未被模型引用，
        # 只要它被替换、删除或变得不可读，就不能返回模型已经看过的内容。
        references = [reference(row) for row in rows]
        current = await to_thread.run_sync(lambda: visible_evidence(
            database, caller.acl, references, folder_id, scope_question=question,
        ))
        if current is None:
            if chunk_ordinal is not None:
                raise ChunkNotFound
            return refusal
        if result.refused:
            return refusal
    except ChunkNotFound:
        raise HTTPException(404, "Document or chunk not found") from None
    except ChatUnavailable:
        raise HTTPException(503, "Answer model temporarily unavailable") from None
    except EmbeddingUnavailable:
        raise HTTPException(503, "Embedding service unavailable") from None
    except TOOL_FAILURES:
        raise HTTPException(503, "Knowledge base unavailable") from None
    return generated_answer(result, current, mode)


def validate_current_evidence(database: str, engine: Engine, caller: Caller, payload: ValidateEvidenceRequest) -> bool:
    with engine.connect() as checkout:
        db = checkout.connection.driver_connection
        if db.info.transaction_status != TransactionStatus.IDLE:
            checkout.invalidate()
            raise RuntimeError("Evidence validation requires an idle database connection")
        row_factory = db.row_factory
        try:
            with checkout.begin():
                checkout.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                db.row_factory = dict_row
                try:
                    return visible_evidence(
                        database, caller.acl, [item.model_dump() for item in payload.references],
                        scope_question=payload.scope_question.strip(), transaction=db,
                    ) is not None
                finally:
                    db.row_factory = row_factory
        except psycopg.Error as error:
            # Raw driver queries bypass SQLAlchemy's disconnect handling.
            checkout.invalidate(error)
            raise


def register_ranked_evidence(app, caller_dependency, database, load_models, validation_engine: Engine) -> None:
    @app.post("/v1/evidence/ranked")
    async def ranked_evidence(request: Request, caller: Caller = caller_dependency) -> dict:
        try:
            payload = RankedEvidenceRequest.model_validate_json(await read_body(request, 8192))
        except ValidationError:
            raise HTTPException(422, "Invalid evidence request") from None
        try:
            settings = await to_thread.run_sync(load_models, "embedding")
            embedding = EmbeddingClient.from_configuration(settings[0])
            rows = await to_thread.run_sync(lambda: retrieve(
                database, caller.acl, payload.question.strip(), embedding,
                ranked=True, scope_question=payload.scope_question.strip(),
            ))
        except (EmbeddingUnavailable, *TOOL_FAILURES):
            raise HTTPException(503, "Knowledge base unavailable") from None
        return {"citations": [citation(row) for row in rows], "references": [reference(row) for row in rows]}

    @app.post("/v1/evidence/validate")
    async def validate_evidence(request: Request, caller: Caller = caller_dependency) -> dict:
        try:
            payload = ValidateEvidenceRequest.model_validate_json(await read_body(request, 8192))
        except ValidationError:
            raise HTTPException(422, "Invalid evidence validation request") from None
        try:
            valid = await to_thread.run_sync(validate_current_evidence, database, validation_engine, caller, payload)
        except (SQLAlchemyError, *TOOL_FAILURES):
            raise HTTPException(503, "Knowledge base unavailable") from None
        return {"valid": valid}


def register(app, caller_dependency, database, load_models, *, validation_engine: Engine) -> None:
    register_ranked_evidence(app, caller_dependency, database, load_models, validation_engine)

    @app.post("/v1/evidence")
    async def evidence(request: Request, caller: Caller = caller_dependency) -> dict:
        data = await read_body(request, 8192)
        try:
            payload = Question.model_validate_json(data)
            if payload.model_fields_set != {"question"} or not payload.question.strip():
                raise ValueError
        except ValueError:
            raise HTTPException(422, "Invalid evidence request") from None
        question = payload.question.strip()
        try:
            rows = await to_thread.run_sync(lambda: retrieve(database, caller.acl, question, extract=True))
            if not rows:
                settings = await to_thread.run_sync(load_models, "embedding")
                embedding = EmbeddingClient.from_configuration(settings[0])
                rows = await to_thread.run_sync(retrieve, database, caller.acl, question, embedding)
        except (EmbeddingUnavailable, *TOOL_FAILURES):
            raise HTTPException(503, "Knowledge base unavailable") from None
        response = {"citations": [citation(row) for row in rows]}
        if rows and all("support" in row for row in rows):
            excerpts = [supporting_excerpt(row) for row in rows]
            response.update(excerpts=excerpts, grounded_answer="\n\n".join(item["text"] for item in excerpts))
        return response

    @app.post("/v1/ask")
    async def ask(request: Request, caller: Caller = caller_dependency) -> dict:
        data = await read_body(request, 8192)
        try:
            payload = Question.model_validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid question") from exc
        question = payload.question.strip()
        if not question:
            raise HTTPException(422, "Invalid question")
        folder_id = None
        if "chunk_ordinal" in payload.model_fields_set and (
            payload.chunk_ordinal is None
            or payload.document_id is None
            or "folder_id" in payload.model_fields_set
        ):
            raise HTTPException(422, "Chunk scope requires a document and positive ordinal")
        if "folder_id" in payload.model_fields_set:
            if payload.document_id is not None:
                raise HTTPException(422, "Choose one question scope")
            folder_id = payload.folder_id or "root"
        return await answer(
            database,
            load_models,
            caller,
            question,
            payload.document_id,
            folder_id,
            payload.chunk_ordinal,
        )
