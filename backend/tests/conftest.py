from collections.abc import Generator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.chat import get_chat_provider
from app.db import LOCAL_USER_ID, get_db
from app.main import app
from app.models import Base, User


class FakeProvider:
    model = "test-model"

    def __init__(self) -> None:
        self.requests: list[list[dict[str, str]]] = []

    def stream_chat(self, messages: list[dict[str, str]]) -> Generator[str, None, None]:
        self.requests.append(messages)
        yield "测试"
        yield "回复"

    def complete_json(self, messages: list[dict[str, str]]) -> dict:
        return {
            "basics": {"name": "张三", "email": "zhangsan@example.com", "location": "上海"},
            "summary": "专注大模型应用开发。",
            "skills": ["Python", "FastAPI", "Qwen3"],
            "experience": [],
            "projects": ["JobPilot：实现多会话求职助手。"],
            "education": ["某大学 计算机科学"],
            "certifications": [],
            "languages": [],
            "field_evidence": {"skills": ["Python", "FastAPI", "Qwen3"]},
        }


@pytest.fixture
def test_provider() -> FakeProvider:
    return FakeProvider()


@pytest.fixture
def test_session_factory():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    TestSession = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    yield TestSession
    Base.metadata.drop_all(engine)
    engine.dispose()


@pytest.fixture
def client(test_provider: FakeProvider, test_session_factory) -> Generator[TestClient, None, None]:
    with test_session_factory() as session:
        session.add(User(id=LOCAL_USER_ID))
        session.commit()

    def override_get_db() -> Generator[Session, None, None]:
        with test_session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_chat_provider] = lambda: test_provider
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


@pytest.fixture
def make_conversation():
    def create(client: TestClient, *, context_text: str = "") -> str:
        response = client.post("/api/conversations", json={"title": "测试会话"})
        assert response.status_code == 201
        conversation_id = response.json()["id"]
        if context_text:
            updated = client.patch(
                f"/api/conversations/{conversation_id}",
                json={"context_text": context_text},
            )
            assert updated.status_code == 200
        return conversation_id

    return create
