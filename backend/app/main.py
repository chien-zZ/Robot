import json
from datetime import datetime, timezone
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.chat import ModelProviderError, OpenAICompatibleProvider, build_model_messages, get_chat_provider
from app.config import settings
from app.db import get_current_user_id, get_db
from app.models import CandidateProfile, Conversation, KnowledgeItem, Message, Resume, ResumeVersion
from app.resume_parser import parse_markdown_resume_with_model
from app.schemas import (
    ConversationCreate,
    ConversationOut,
    ConversationPatch,
    CandidateProfileOut,
    CandidateProfilePatch,
    KnowledgeCreate,
    KnowledgeOut,
    KnowledgePatch,
    MessageCreate,
    MessageOut,
    ResumeConfirm,
    ResumeImport,
    ResumeOut,
    ResumeVersionOut,
)

app = FastAPI(title=settings.app_name, version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "DELETE"],
    allow_headers=["Content-Type"],
)

DbSession = Annotated[Session, Depends(get_db)]


def current_user_id(session: DbSession) -> UUID:
    return get_current_user_id(session)


UserId = Annotated[UUID, Depends(current_user_id)]


def _conversation_or_404(session: Session, conversation_id: UUID, user_id: UUID) -> Conversation:
    conversation = session.scalar(
        select(Conversation).where(
            Conversation.id == conversation_id,
            Conversation.user_id == user_id,
        )
    )
    if conversation is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return conversation


def _conversation_out(session: Session, conversation: Conversation) -> ConversationOut:
    count = session.scalar(
        select(func.count(Message.id)).where(Message.conversation_id == conversation.id)
    ) or 0
    return ConversationOut(
        id=conversation.id,
        title=conversation.title,
        mode=conversation.mode,
        context_text=conversation.context_text,
        created_at=conversation.created_at,
        updated_at=conversation.updated_at,
        archived_at=conversation.archived_at,
        message_count=count,
    )


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "app": settings.app_name}


@app.get("/api/config")
def public_config() -> dict[str, str]:
    return {"model": settings.llm_model}


def _resume_version_out(version: ResumeVersion) -> ResumeVersionOut:
    return ResumeVersionOut(
        id=version.id,
        resume_id=version.resume_id,
        source_markdown=version.source_markdown,
        structured_json=version.structured_json,
        parser_name=version.parser_name,
        status=version.status,
        confirmed_at=version.confirmed_at,
        created_at=version.created_at,
    )


def _resume_out(resume: Resume) -> ResumeOut:
    return ResumeOut(
        id=resume.id,
        title=resume.title,
        current_version_id=resume.current_version_id,
        status=resume.status,
        created_at=resume.created_at,
        updated_at=resume.updated_at,
        versions=[_resume_version_out(version) for version in resume.versions],
    )


def _resume_for_user(session: Session, resume_id: UUID, user_id: UUID) -> Resume:
    resume = session.scalar(select(Resume).where(Resume.id == resume_id, Resume.user_id == user_id))
    if resume is None:
        raise HTTPException(status_code=404, detail="简历不存在")
    return resume


def _version_for_user(session: Session, version_id: UUID, user_id: UUID) -> ResumeVersion:
    version = session.scalar(
        select(ResumeVersion).where(ResumeVersion.id == version_id, ResumeVersion.user_id == user_id)
    )
    if version is None:
        raise HTTPException(status_code=404, detail="简历版本不存在")
    return version


def _confirmed_fact_context(session: Session, user_id: UUID) -> str:
    resume = session.scalar(
        select(Resume).where(Resume.user_id == user_id, Resume.current_version_id.is_not(None))
    )
    parts: list[str] = []
    if resume is not None:
        version = session.scalar(
            select(ResumeVersion).where(
                ResumeVersion.id == resume.current_version_id,
                ResumeVersion.user_id == user_id,
                ResumeVersion.status == "confirmed",
            )
        )
        if version is not None:
            facts = dict(version.structured_json)
            basics = facts.get("basics")
            if isinstance(basics, dict):
                basics = {key: value for key, value in basics.items() if key not in {"email", "phone"}}
                facts["basics"] = basics
            parts.append("已确认简历事实（已省略邮箱和电话）：\n" + json.dumps(facts, ensure_ascii=False))
    profile = session.scalar(select(CandidateProfile).where(CandidateProfile.user_id == user_id))
    if profile is not None and profile.status == "confirmed":
        preferences = profile.preferences_json or {}
        usable_preferences = {
            key: value
            for key, value in preferences.items()
            if value not in (None, "", "未确认", [])
        }
        if usable_preferences:
            parts.append("用户已确认的求职偏好：\n" + json.dumps(usable_preferences, ensure_ascii=False))
    confirmed_knowledge = session.scalars(
        select(KnowledgeItem)
        .where(
            KnowledgeItem.user_id == user_id,
            KnowledgeItem.confirmed.is_(True),
            KnowledgeItem.sensitivity == "normal",
        )
        .order_by(KnowledgeItem.created_at.desc())
        .limit(100)
    ).all()
    if confirmed_knowledge:
        parts.append("已确认知识条目：\n" + "\n".join(f"- {item.content}" for item in confirmed_knowledge))
    return "\n\n".join(parts)


@app.get("/api/resumes", response_model=list[ResumeOut])
def list_resumes(session: DbSession, user_id: UserId) -> list[ResumeOut]:
    resumes = session.scalars(select(Resume).where(Resume.user_id == user_id).order_by(Resume.updated_at.desc())).all()
    return [_resume_out(resume) for resume in resumes]


@app.post("/api/resumes/import", response_model=ResumeOut, status_code=201)
def import_resume(
    body: ResumeImport,
    session: DbSession,
    user_id: UserId,
    provider: Annotated[OpenAICompatibleProvider, Depends(get_chat_provider)],
) -> ResumeOut:
    markdown = body.source_markdown.replace("\x00", "").strip()
    if not markdown:
        raise HTTPException(status_code=422, detail="简历内容不能为空")
    resume = session.scalar(
        select(Resume).where(Resume.user_id == user_id).order_by(Resume.updated_at.desc())
    )
    if resume is None:
        resume = Resume(user_id=user_id, title=body.title.strip())
        session.add(resume)
        session.flush()
    elif body.title.strip():
        resume.title = body.title.strip()
    parsed_resume, parser_name = parse_markdown_resume_with_model(markdown, provider.complete_json)
    version = ResumeVersion(
        user_id=user_id,
        resume_id=resume.id,
        source_markdown=markdown,
        structured_json=parsed_resume,
        parser_name=parser_name,
        status="pending_confirmation",
    )
    session.add(version)
    resume.updated_at = datetime.now(timezone.utc)
    session.commit()
    session.refresh(resume)
    return _resume_out(resume)


@app.get("/api/resumes/{resume_id}/versions", response_model=list[ResumeVersionOut])
def list_resume_versions(resume_id: UUID, session: DbSession, user_id: UserId) -> list[ResumeVersionOut]:
    resume = _resume_for_user(session, resume_id, user_id)
    return [_resume_version_out(version) for version in resume.versions]


@app.get("/api/resume-versions/{version_id}", response_model=ResumeVersionOut)
def get_resume_version(version_id: UUID, session: DbSession, user_id: UserId) -> ResumeVersionOut:
    return _resume_version_out(_version_for_user(session, version_id, user_id))


@app.post("/api/resume-versions/{version_id}/confirm", response_model=ResumeVersionOut)
def confirm_resume_version(
    version_id: UUID,
    body: ResumeConfirm,
    session: DbSession,
    user_id: UserId,
) -> ResumeVersionOut:
    version = _version_for_user(session, version_id, user_id)
    resume = _resume_for_user(session, version.resume_id, user_id)
    if body.structured_json is not None:
        version.structured_json = body.structured_json
    version.status = "confirmed"
    version.confirmed_at = datetime.now(timezone.utc)
    resume.current_version_id = version.id
    resume.updated_at = datetime.now(timezone.utc)
    profile = session.scalar(select(CandidateProfile).where(CandidateProfile.user_id == user_id))
    if profile is None:
        profile = CandidateProfile(user_id=user_id, facts_version_id=version.id, status="draft")
        session.add(profile)
    else:
        profile.facts_version_id = version.id
        profile.updated_at = datetime.now(timezone.utc)
    session.commit()
    session.refresh(version)
    return _resume_version_out(version)


@app.post("/api/resume-versions/{version_id}/use", response_model=ResumeOut)
def use_resume_version(version_id: UUID, session: DbSession, user_id: UserId) -> ResumeOut:
    version = _version_for_user(session, version_id, user_id)
    if version.status != "confirmed":
        raise HTTPException(status_code=409, detail="只有已确认的简历版本才能设为当前版本")
    resume = _resume_for_user(session, version.resume_id, user_id)
    resume.current_version_id = version.id
    resume.updated_at = datetime.now(timezone.utc)
    session.commit()
    session.refresh(resume)
    return _resume_out(resume)


@app.get("/api/knowledge", response_model=list[KnowledgeOut])
def list_knowledge(
    session: DbSession,
    user_id: UserId,
    confirmed_only: bool = Query(default=False),
) -> list[KnowledgeOut]:
    statement = select(KnowledgeItem).where(KnowledgeItem.user_id == user_id)
    if confirmed_only:
        statement = statement.where(KnowledgeItem.confirmed.is_(True))
    statement = statement.order_by(KnowledgeItem.created_at.desc())
    return list(session.scalars(statement).all())


@app.post("/api/knowledge", response_model=KnowledgeOut, status_code=201)
def create_knowledge(body: KnowledgeCreate, session: DbSession, user_id: UserId) -> KnowledgeOut:
    item = KnowledgeItem(
        user_id=user_id,
        content=body.content.strip(),
        item_type=body.item_type,
        source=body.source,
        evidence_json=body.evidence_json,
        sensitivity=body.sensitivity,
        confirmed=False,
    )
    session.add(item)
    session.commit()
    session.refresh(item)
    return item


@app.patch("/api/knowledge/{item_id}", response_model=KnowledgeOut)
def patch_knowledge(
    item_id: UUID,
    body: KnowledgePatch,
    session: DbSession,
    user_id: UserId,
) -> KnowledgeOut:
    item = session.scalar(select(KnowledgeItem).where(KnowledgeItem.id == item_id, KnowledgeItem.user_id == user_id))
    if item is None:
        raise HTTPException(status_code=404, detail="知识条目不存在")
    changes = body.model_dump(exclude_unset=True)
    if changes.get("content") is not None:
        updated_content = changes["content"].strip()
        if updated_content != item.content:
            item.content = updated_content
            item.confirmed = False
            item.confirmed_at = None
    elif "confirmed" in changes and changes["confirmed"] is not None:
        item.confirmed = changes["confirmed"]
        item.confirmed_at = datetime.now(timezone.utc) if item.confirmed else None
    session.commit()
    session.refresh(item)
    return item


DEFAULT_PREFERENCES = {
    "target_roles": [],
    "cities": [],
    "remote_preference": "未确认",
    "salary_min": "",
    "salary_max": "",
    "employment_type": "未确认",
    "degree_requirement": "未确认",
    "experience_years": "",
    "excluded_industries": [],
    "reply_start": "09:00",
    "reply_end": "22:00",
}


@app.get("/api/candidate-profile", response_model=CandidateProfileOut)
def get_candidate_profile(session: DbSession, user_id: UserId) -> CandidateProfileOut:
    profile = session.scalar(select(CandidateProfile).where(CandidateProfile.user_id == user_id))
    if profile is None:
        profile = CandidateProfile(user_id=user_id, preferences_json=DEFAULT_PREFERENCES.copy(), status="draft")
        session.add(profile)
        session.commit()
        session.refresh(profile)
    elif not profile.preferences_json:
        profile.preferences_json = DEFAULT_PREFERENCES.copy()
        session.commit()
        session.refresh(profile)
    return profile


@app.patch("/api/candidate-profile", response_model=CandidateProfileOut)
def patch_candidate_profile(
    body: CandidateProfilePatch,
    session: DbSession,
    user_id: UserId,
) -> CandidateProfileOut:
    profile = session.scalar(select(CandidateProfile).where(CandidateProfile.user_id == user_id))
    if profile is None:
        profile = CandidateProfile(user_id=user_id, preferences_json=DEFAULT_PREFERENCES.copy(), status="draft")
        session.add(profile)
        session.flush()
    changes = body.model_dump(exclude_unset=True)
    if changes.get("summary") is not None:
        profile.summary = changes["summary"].strip()
    if changes.get("preferences_json") is not None:
        profile.preferences_json = {**DEFAULT_PREFERENCES, **changes["preferences_json"]}
        profile.status = "confirmed"
    profile.updated_at = datetime.now(timezone.utc)
    session.commit()
    session.refresh(profile)
    return profile


@app.get("/api/conversations", response_model=list[ConversationOut])
def list_conversations(
    session: DbSession,
    user_id: UserId,
    include_archived: bool = Query(default=False),
) -> list[ConversationOut]:
    statement = select(Conversation).where(Conversation.user_id == user_id)
    if not include_archived:
        statement = statement.where(Conversation.archived_at.is_(None))
    statement = statement.order_by(Conversation.updated_at.desc(), Conversation.created_at.desc())
    return [_conversation_out(session, item) for item in session.scalars(statement).all()]


@app.post("/api/conversations", response_model=ConversationOut, status_code=201)
def create_conversation(
    body: ConversationCreate,
    session: DbSession,
    user_id: UserId,
) -> ConversationOut:
    conversation = Conversation(user_id=user_id, title=body.title.strip(), mode=body.mode)
    session.add(conversation)
    session.commit()
    session.refresh(conversation)
    return _conversation_out(session, conversation)


@app.get("/api/conversations/{conversation_id}", response_model=ConversationOut)
def get_conversation(
    conversation_id: UUID,
    session: DbSession,
    user_id: UserId,
) -> ConversationOut:
    return _conversation_out(session, _conversation_or_404(session, conversation_id, user_id))


@app.patch("/api/conversations/{conversation_id}", response_model=ConversationOut)
def patch_conversation(
    conversation_id: UUID,
    body: ConversationPatch,
    session: DbSession,
    user_id: UserId,
) -> ConversationOut:
    conversation = _conversation_or_404(session, conversation_id, user_id)
    changes = body.model_dump(exclude_unset=True)
    if "title" in changes and changes["title"] is not None:
        conversation.title = changes["title"]
    if "context_text" in changes and changes["context_text"] is not None:
        if len(changes["context_text"]) > settings.max_context_characters:
            raise HTTPException(status_code=413, detail="会话上下文过长")
        conversation.context_text = changes["context_text"]
    if "mode" in changes and changes["mode"] is not None:
        conversation.mode = changes["mode"]
    if changes.get("archived") is True:
        conversation.archived_at = datetime.now(timezone.utc)
    elif changes.get("archived") is False:
        conversation.archived_at = None
    session.commit()
    session.refresh(conversation)
    return _conversation_out(session, conversation)


@app.delete("/api/conversations/{conversation_id}", status_code=204)
def delete_conversation(conversation_id: UUID, session: DbSession, user_id: UserId) -> Response:
    conversation = _conversation_or_404(session, conversation_id, user_id)
    session.delete(conversation)
    session.commit()
    return Response(status_code=204)


@app.get("/api/conversations/{conversation_id}/messages", response_model=list[MessageOut])
def list_messages(
    conversation_id: UUID,
    session: DbSession,
    user_id: UserId,
    limit: int = Query(default=200, ge=1, le=500),
) -> list[MessageOut]:
    _conversation_or_404(session, conversation_id, user_id)
    statement = (
        select(Message)
        .where(Message.conversation_id == conversation_id, Message.user_id == user_id)
        .order_by(Message.created_at.desc())
        .limit(limit)
    )
    return list(reversed(session.scalars(statement).all()))


def _sse(event: str, payload: dict[str, object]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


@app.post("/api/conversations/{conversation_id}/messages")
def send_message(
    conversation_id: UUID,
    body: MessageCreate,
    session: DbSession,
    user_id: UserId,
    provider: Annotated[OpenAICompatibleProvider, Depends(get_chat_provider)],
) -> StreamingResponse:
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=422, detail="消息不能为空")
    if len(content) > settings.max_message_characters:
        raise HTTPException(status_code=413, detail="消息过长")

    conversation = _conversation_or_404(session, conversation_id, user_id)
    existing_user_message = session.scalar(
        select(func.count(Message.id)).where(
            Message.conversation_id == conversation_id,
            Message.user_id == user_id,
            Message.role == "user",
        )
    ) or 0
    user_message = Message(
        user_id=user_id,
        conversation_id=conversation_id,
        role="user",
        content=content,
        status="pending",
    )
    session.add(user_message)
    conversation.updated_at = datetime.now(timezone.utc)
    if existing_user_message == 0 and conversation.title == "新对话":
        conversation.title = content.splitlines()[0][:60]
    session.commit()

    recent = session.scalars(
        select(Message)
        .where(
            Message.conversation_id == conversation_id,
            Message.user_id == user_id,
            Message.status == "complete",
        )
        .order_by(Message.created_at.desc())
        .limit(max(0, settings.chat_history_limit - 1))
    ).all()
    history = [(message.role, message.content) for message in reversed(recent)]
    history.append(("user", content))
    confirmed_context = _confirmed_fact_context(session, user_id)
    combined_context = "\n\n".join(item for item in [confirmed_context, conversation.context_text] if item.strip())
    model_messages = build_model_messages(
        context_text=combined_context,
        history=history,
        mode=conversation.mode,
    )
    context_snapshot = combined_context
    model_name = provider.model
    conversation_id_for_stream = conversation.id
    session.commit()

    def event_stream():
        response_parts: list[str] = []
        provider_stream = provider.stream_chat(model_messages)
        try:
            for part in provider_stream:
                response_parts.append(part)
                yield _sse("token", {"content": part})
            response_content = "".join(response_parts)
            assistant_message = Message(
                user_id=user_id,
                conversation_id=conversation_id_for_stream,
                role="assistant",
                content=response_content,
                status="complete",
                model=model_name,
                context_snapshot=context_snapshot,
            )
            current_conversation = session.scalar(
                select(Conversation)
                .where(Conversation.id == conversation_id_for_stream, Conversation.user_id == user_id)
                .execution_options(populate_existing=True)
            )
            if current_conversation is None:
                yield _sse("error", {"message": "会话已删除，回复未保存。"})
                return
            current_user_message = session.scalar(
                select(Message)
                .where(Message.id == user_message.id, Message.user_id == user_id)
                .execution_options(populate_existing=True)
            )
            if current_user_message is None:
                yield _sse("error", {"message": "原始问题已删除，回复未保存。"})
                return
            session.add(assistant_message)
            current_user_message.status = "complete"
            current_conversation.updated_at = datetime.now(timezone.utc)
            session.commit()
            yield _sse("done", {"message_id": str(assistant_message.id), "content": response_content})
        except GeneratorExit:
            close_stream = getattr(provider_stream, "close", None)
            if close_stream is not None:
                close_stream()
            try:
                current_conversation = session.scalar(
                    select(Conversation)
                    .where(Conversation.id == conversation_id_for_stream, Conversation.user_id == user_id)
                    .execution_options(populate_existing=True)
                )
                if current_conversation is not None:
                    pending_user_message = session.scalar(
                        select(Message)
                        .where(Message.id == user_message.id, Message.user_id == user_id)
                        .execution_options(populate_existing=True)
                    )
                    if pending_user_message is not None and pending_user_message.status == "pending":
                        pending_user_message.status = "interrupted"
                        current_conversation.updated_at = datetime.now(timezone.utc)
                        session.add(
                            Message(
                                user_id=user_id,
                                conversation_id=conversation_id_for_stream,
                                role="assistant",
                                content="".join(response_parts),
                                status="interrupted",
                                model=model_name,
                                context_snapshot=context_snapshot,
                            )
                        )
                        session.commit()
            except Exception:
                session.rollback()
            raise
        except ModelProviderError as exc:
            partial_content = "".join(response_parts)
            current_conversation = session.scalar(
                select(Conversation)
                .where(Conversation.id == conversation_id_for_stream, Conversation.user_id == user_id)
                .execution_options(populate_existing=True)
            )
            if current_conversation is not None:
                pending_user_message = session.scalar(
                    select(Message)
                    .where(Message.id == user_message.id, Message.user_id == user_id)
                    .execution_options(populate_existing=True)
                )
                if pending_user_message is not None:
                    pending_user_message.status = "failed"
                current_conversation.updated_at = datetime.now(timezone.utc)
                session.add(
                    Message(
                        user_id=user_id,
                        conversation_id=conversation_id_for_stream,
                        role="assistant",
                        content=partial_content,
                        status="failed",
                        model=model_name,
                        context_snapshot=context_snapshot,
                    )
                )
                session.commit()
            yield _sse("error", {"message": str(exc)})
        except Exception as exc:
            partial_content = "".join(response_parts)
            session.rollback()
            current_conversation = session.scalar(
                select(Conversation)
                .where(Conversation.id == conversation_id_for_stream, Conversation.user_id == user_id)
                .execution_options(populate_existing=True)
            )
            if current_conversation is not None:
                pending_user_message = session.scalar(
                    select(Message)
                    .where(Message.id == user_message.id, Message.user_id == user_id)
                    .execution_options(populate_existing=True)
                )
                if pending_user_message is not None:
                    pending_user_message.status = "failed"
                current_conversation.updated_at = datetime.now(timezone.utc)
                session.add(
                    Message(
                        user_id=user_id,
                        conversation_id=conversation_id_for_stream,
                        role="assistant",
                        content=partial_content,
                        status="failed",
                        model=model_name,
                        context_snapshot=context_snapshot,
                    )
                )
                session.commit()
            yield _sse("error", {"message": "回复生成失败，请检查服务状态后重试。"})

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
