import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from myproject_kb.api import create_app
from myproject_kb.db import migrate

TOKEN = "synthetic-service-token-only"


@pytest.fixture(autouse=True)
def disable_live_models(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """测试只使用本地规则或显式设置的替身模型配置。"""
    monkeypatch.setenv("MYPROJECT_KB_MODEL_ENV_FILE", str(tmp_path / ".env"))
    monkeypatch.delenv("MYPROJECT_KB_RUN_DATABASE_URL", raising=False)
    for model in ("CHAT", "EMBEDDING"):
        for setting in ("BASE_URL", "MODEL", "API_KEY", "ENABLED"):
            monkeypatch.delenv(f"MYPROJECT_KB_{model}_{setting}", raising=False)


@pytest.fixture
def database(tmp_path: Path) -> Path:
    path = tmp_path / "knowledge.sqlite"
    migrate(path)
    return path


@pytest.fixture
def client(database: Path, monkeypatch: pytest.MonkeyPatch):
    source = str(Path(__file__).resolve().parents[1] / "src")
    paths = [source, os.environ.get("PYTHONPATH", "")]
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join(filter(None, paths)))
    with TestClient(create_app(database, TOKEN)) as test_client:
        yield test_client
