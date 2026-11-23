"""定义知识库支持的两个模型及独立配置文件的位置。"""

import os
from pathlib import Path
from typing import Literal

from myproject_model_settings import ModelFields, ModelSettingsStore
from pydantic import BaseModel, ConfigDict, Field, SecretStr

ModelKind = Literal["embedding", "chat"]
MODEL_FIELDS: dict[ModelKind, ModelFields] = {
    "embedding": ModelFields(
        "MYPROJECT_KB_EMBEDDING_BASE_URL",
        "MYPROJECT_KB_EMBEDDING_MODEL",
        "MYPROJECT_KB_EMBEDDING_API_KEY",
        "MYPROJECT_KB_EMBEDDING_ENABLED",
    ),
    "chat": ModelFields(
        "MYPROJECT_KB_CHAT_BASE_URL",
        "MYPROJECT_KB_CHAT_MODEL",
        "MYPROJECT_KB_CHAT_API_KEY",
        "MYPROJECT_KB_CHAT_ENABLED",
    ),
}


class ModelSettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    base_url: str = Field(max_length=2048)
    model: str = Field(max_length=512)
    api_key: SecretStr | None = Field(default=None, max_length=4096)
    clear_api_key: bool = False
    enabled: bool | None = None


def settings_store() -> ModelSettingsStore:
    """测试和独立实例可覆盖路径，覆盖后不会读取默认配置文件。"""
    configured_path = os.environ.get("MYPROJECT_KB_MODEL_ENV_FILE")
    path = (
        Path(configured_path) if configured_path else Path(__file__).resolve().parents[2] / ".env"
    )
    return ModelSettingsStore(path)
