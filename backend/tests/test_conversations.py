from uuid import uuid4

from app.models import Conversation, User


def test_conversation_context_is_persisted_and_isolated(client, make_conversation) -> None:
    first_id = make_conversation(client, context_text="背景 A")
    second_id = make_conversation(client, context_text="背景 B")

    first = client.get(f"/api/conversations/{first_id}").json()
    second = client.get(f"/api/conversations/{second_id}").json()

    assert first["context_text"] == "背景 A"
    assert second["context_text"] == "背景 B"


def test_conversation_crud_and_archive(client, make_conversation) -> None:
    conversation_id = make_conversation(client)

    renamed = client.patch(
        f"/api/conversations/{conversation_id}",
        json={"title": "新标题", "archived": True},
    )
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "新标题"
    assert renamed.json()["archived_at"] is not None
    assert client.get("/api/conversations").json() == []
    assert len(client.get("/api/conversations?include_archived=true").json()) == 1

    deleted = client.delete(f"/api/conversations/{conversation_id}")
    assert deleted.status_code == 204
    assert client.get(f"/api/conversations/{conversation_id}").status_code == 404


def test_conversation_title_cannot_be_blank(client) -> None:
    response = client.post("/api/conversations", json={"title": "   "})

    assert response.status_code == 422
    created = client.post("/api/conversations", json={"title": "有标题"})
    patched = client.patch(
        f"/api/conversations/{created.json()['id']}",
        json={"title": "   "},
    )
    assert patched.status_code == 422


def test_user_cannot_read_another_users_conversation(client, test_session_factory) -> None:
    other_user_id = uuid4()
    other_conversation_id = uuid4()
    with test_session_factory() as session:
        session.add(User(id=other_user_id, email="other@example.test"))
        session.add(
            Conversation(
                id=other_conversation_id,
                user_id=other_user_id,
                title="私有会话",
                context_text="秘密背景",
            )
        )
        session.commit()

    assert client.get(f"/api/conversations/{other_conversation_id}").status_code == 404


def test_candidate_preferences_are_separate_from_resume_facts(client) -> None:
    profile = client.get("/api/candidate-profile")
    assert profile.status_code == 200
    assert profile.json()["preferences_json"]["cities"] == []

    updated = client.patch(
        "/api/candidate-profile",
        json={"preferences_json": {"cities": ["上海"], "salary_min": "20K"}},
    )
    assert updated.status_code == 200
    assert updated.json()["preferences_json"]["cities"] == ["上海"]
    assert updated.json()["preferences_json"]["salary_min"] == "20K"
    assert updated.json()["facts_version_id"] is None
