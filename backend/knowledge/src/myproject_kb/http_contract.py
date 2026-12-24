import re
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from anyio import fail_after
from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator

from .parsing import upload_limit

IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
CHUNK_PAGE_SIZE = 3
CHUNK_CURSOR = re.compile(r"([0-9a-f]{32})\.([1-9][0-9]{0,8})")
REFUSAL = "知识库中未找到依据"
Visibility = Literal["private", "workspace"]


@dataclass(frozen=True)
class Caller:
    workspace: str
    principal: str
    role: str

    @property
    def acl(self) -> tuple[str, str]:
        return self.workspace, self.principal


class DocumentLocation(BaseModel):
    folder_id: str | None = Field(pattern=r"^[0-9a-f]{32}$")


def valid_name(name: str) -> bool:
    return (
        bool(name.strip())
        and len(name) <= 200
        and not any(ch in name for ch in "/\\:")
        and name.isprintable()
    )


class PreflightItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(min_length=1, max_length=256)
    folder_path: list[str]
    filename: str
    digest: str = Field(pattern=r"^[0-9a-fA-F]{64}$")

    @field_validator("folder_path", "filename")
    @classmethod
    def safe_names(cls, value):
        for part in value if isinstance(value, list) else [value]:
            if not valid_name(part) or part in (".", "..") or part != part.strip():
                raise ValueError("Invalid path component")
        return value


class PreflightRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    folder_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    visibility: Visibility
    items: list[PreflightItem] = Field(min_length=1, max_length=200)

    @field_validator("items")
    @classmethod
    def unique_keys(cls, items):
        if len({item.key for item in items}) != len(items):
            raise ValueError("Duplicate preflight key")
        return items


class Question(BaseModel):
    """片段从属于单篇文档，文档与分类互斥。显式空分类代表根目录。"""

    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=1, max_length=500)
    document_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    folder_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    chunk_ordinal: int | None = Field(default=None, strict=True, gt=0)


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request: str = Field(min_length=1, max_length=500)


class ChecklistRequest(BaseModel):
    """办事清单仅接受一个文档编号，和自由文本处理方案互斥。"""

    model_config = ConfigDict(extra="forbid")
    kind: Literal["checklist"]
    document_id: str = Field(pattern=r"^[0-9a-f]{32}$")


RUN_REQUEST = TypeAdapter(RunRequest | ChecklistRequest)


class FolderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)
    parent_id: str | None = Field(default=None, max_length=128)


class EditFolder(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)


class EditDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(default="", min_length=1, max_length=200)
    folder_id: str | None = Field(default=None, max_length=128)


class BatchItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["folder", "document"]
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    parent_id: str | None = Field(pattern=r"^[0-9a-f]{32}$")


class BatchSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[BatchItem] = Field(min_length=1)

    @field_validator("items")
    @classmethod
    def unique_items(cls, items: list[BatchItem]) -> list[BatchItem]:
        if len({(item.kind, item.id) for item in items}) != len(items):
            raise ValueError("Duplicate library item")
        return items


class BatchMove(BatchSelection):
    target_folder_id: str | None = Field(pattern=r"^[0-9a-f]{32}$")


class BatchDelete(BatchSelection):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


async def read_body(request: Request, limit: int) -> bytes:
    data = bytearray()
    try:
        with fail_after(10):
            async for block in request.stream():
                if len(block) > limit - len(data):
                    raise HTTPException(413, "Request body too large")
                data.extend(block)
    except TimeoutError as exc:
        raise HTTPException(408, "Request body timeout") from exc
    return bytes(data)


async def read_document_body(request: Request, filename: str) -> bytes:
    """按文档类型读取请求，空 Markdown 交由解析器统一报错。"""
    data = await read_body(request, upload_limit(filename))
    if not data and Path(filename).suffix.lower() != ".md":
        raise HTTPException(422, "Empty document")
    return data
