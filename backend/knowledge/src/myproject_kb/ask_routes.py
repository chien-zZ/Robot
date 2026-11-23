import json

from anyio import to_thread
from fastapi import HTTPException, Request
from pydantic import ValidationError

from .chat import ChatClient, ChatUnavailable
from .embedding import (
    EmbeddingClient,
    EmbeddingUnavailable,
)
from .policy_answers import answer_policy_question
from .search import ChunkNotFound, retrieve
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
    embedding, chat = await configured_models(load_models)
    mode = "generated" if chat is not None else "extractive"
    refusal = refusal_answer(document_id, folder_id, chunk_ordinal, mode)
    try:
        local = await to_thread.run_sync(
            answer_policy_question,
            database,
            caller.acl,
            question,
            document_id,
            folder_id,
            chunk_ordinal,
        )
        if local is not None:
            body, sources = local
            return {
                "answer": body,
                "refused": False,
                "citations": [citation(row) for row in sources],
                "answer_mode": "extractive",
                "answer_has_citation_markers": True,
            }
        rows = await to_thread.run_sync(
            retrieve,
            database,
            caller.acl,
            question,
            embedding,
            document_id,
            folder_id,
            chunk_ordinal,
        )
        if not rows:
            return refusal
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
        current = await to_thread.run_sync(
            visible_evidence, database, caller.acl, references, folder_id
        )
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


def register(app, caller_dependency, database, load_models) -> None:
    @app.post("/v1/evidence")
    async def evidence(request: Request, caller: Caller = caller_dependency) -> dict:
        data = await read_body(request, 8192)
        try:
            payload = Question.model_validate_json(data)
            if payload.model_fields_set != {"question"} or not payload.question.strip():
                raise ValueError
        except ValueError:
            raise HTTPException(422, "Invalid evidence request") from None
        settings = await to_thread.run_sync(load_models, "embedding")
        embedding = EmbeddingClient.from_configuration(settings[0])
        try:
            rows = await to_thread.run_sync(retrieve, database, caller.acl, payload.question.strip(), embedding)
        except (EmbeddingUnavailable, *TOOL_FAILURES):
            raise HTTPException(503, "Knowledge base unavailable") from None
        return {"citations": [citation(row) for row in rows]}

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
