from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class ConversationCreate(BaseModel):
    title: str = Field(default="新对话", min_length=1, max_length=160)
    mode: Literal["assistant", "interview", "candidate"] = "assistant"

    @field_validator("title")
    @classmethod
    def title_must_not_be_blank(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("会话标题不能为空")
        return normalized


class ConversationPatch(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=160)
    context_text: str | None = None
    mode: Literal["assistant", "interview", "candidate"] | None = None
    archived: bool | None = None

    @field_validator("title")
    @classmethod
    def title_must_not_be_blank(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("会话标题不能为空")
        return normalized


class ConversationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    title: str
    mode: str
    context_text: str
    created_at: datetime
    updated_at: datetime
    archived_at: datetime | None
    message_count: int = 0


class MessageCreate(BaseModel):
    content: str = Field(min_length=1)


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    conversation_id: UUID
    role: str
    content: str
    status: str
    model: str | None
    context_snapshot: str | None
    created_at: datetime


class ResumeImport(BaseModel):
    title: str = Field(default="我的简历", min_length=1, max_length=160)
    source_markdown: str = Field(min_length=1, max_length=100000)

    @field_validator("title")
    @classmethod
    def resume_title_must_not_be_blank(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("简历名称不能为空")
        return normalized


class ResumeVersionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    resume_id: UUID
    source_markdown: str
    structured_json: dict
    parser_name: str
    status: str
    confirmed_at: datetime | None
    created_at: datetime


class ResumeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    title: str
    current_version_id: UUID | None
    status: str
    created_at: datetime
    updated_at: datetime
    versions: list[ResumeVersionOut] = Field(default_factory=list)


class ResumeConfirm(BaseModel):
    structured_json: dict | None = None


class KnowledgeCreate(BaseModel):
    content: str = Field(min_length=1, max_length=20000)
    item_type: str = Field(default="manual", max_length=48)
    source: str = Field(default="manual", max_length=160)
    evidence_json: dict = Field(default_factory=dict)
    sensitivity: Literal["normal", "sensitive"] = "normal"


class KnowledgePatch(BaseModel):
    content: str | None = Field(default=None, min_length=1, max_length=20000)
    confirmed: bool | None = None


class KnowledgeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    content: str
    item_type: str
    source: str
    evidence_json: dict
    confirmed: bool
    sensitivity: str
    created_at: datetime
    confirmed_at: datetime | None


class CandidateProfilePatch(BaseModel):
    summary: str | None = Field(default=None, max_length=20000)
    preferences_json: dict | None = None


class CandidateProfileOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    facts_version_id: UUID | None
    summary: str
    preferences_json: dict
    status: str
    created_at: datetime
    updated_at: datetime
