import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from myproject_kb.api import create_app

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
from disposable_postgres import isolated_database, test_cluster, uri

TOKEN = "synthetic-service-token-only"


@pytest.fixture(autouse=True)
def disable_live_models(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """测试只使用本地规则或显式设置的替身模型配置。"""
    monkeypatch.setenv("MYPROJECT_KB_MODEL_ENV_FILE", str(tmp_path / ".env"))
    monkeypatch.delenv("ROBOT_TRAVEL_DEMO", raising=False)
    for model in ("CHAT", "EMBEDDING"):
        for setting in ("BASE_URL", "MODEL", "API_KEY", "ENABLED"):
            monkeypatch.delenv(f"MYPROJECT_KB_{model}_{setting}", raising=False)


@pytest.fixture(scope="session")
def pg_cluster():
    with test_cluster() as cluster:
        yield cluster


@pytest.fixture
def database_options(pg_cluster):
    with isolated_database(pg_cluster) as options:
        yield options


@pytest.fixture
def database(database_options) -> str:
    return uri(database_options)


@pytest.fixture
def client(database: str, monkeypatch: pytest.MonkeyPatch):
    source = str(Path(__file__).resolve().parents[1] / "src")
    paths = [source, os.environ.get("PYTHONPATH", "")]
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join(filter(None, paths)))
    with TestClient(create_app(database, TOKEN)) as test_client:
        yield test_client
