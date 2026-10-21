from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=REPOSITORY_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "JobPilot"
    database_url: str = Field(
        default="postgresql+psycopg://jobpilot:jobpilot-local-dev@127.0.0.1:54329/jobpilot",
        validation_alias="JOBPILOT_DATABASE_URL",
    )
    llm_base_url: str = "http://127.0.0.1:11434/v1"
    llm_api_key: str = "ollama"
    llm_model: str = "qwen3:4b"
    llm_timeout: float = 120.0
    llm_temperature: float = 0.2
    cors_origins: str = "http://127.0.0.1:5173,http://localhost:5173"
    max_message_characters: int = 20000
    max_context_characters: int = 30000
    chat_history_limit: int = 40

    @property
    def allowed_origins(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


settings = Settings()
