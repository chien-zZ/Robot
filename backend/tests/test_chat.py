from uuid import UUID

from app.db import LOCAL_USER_ID
from app.main import send_message
from app.schemas import MessageCreate


def test_streamed_chat_uses_and_snapshots_conversation_context(
    client, test_provider, make_conversation
) -> None:
    conversation_id = make_conversation(client, context_text="我做过一个智能助手项目")
    with client.stream(
        "POST",
        f"/api/conversations/{conversation_id}/messages",
        json={"content": "帮我准备自我介绍"},
    ) as response:
        assert response.status_code == 200
        body = "".join(response.iter_text())

    assert "event: token" in body
    assert "测试" in body and "回复" in body
    request_messages = test_provider.requests[0]
    assert "我做过一个智能助手项目" in request_messages[0]["content"]
    assert request_messages[-1] == {"role": "user", "content": "帮我准备自我介绍"}

    messages = client.get(f"/api/conversations/{conversation_id}/messages").json()
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[1]["content"] == "测试回复"
    assert messages[1]["context_snapshot"] == "我做过一个智能助手项目"
    assert messages[1]["model"] == "test-model"


def test_provider_error_is_returned_as_sse_and_saved_as_failed(
    client, test_provider, make_conversation
) -> None:
    conversation_id = make_conversation(client)
    successful_stream = test_provider.stream_chat

    def fail(messages):
        raise RuntimeError("offline")
        yield "unreachable"

    test_provider.stream_chat = fail
    response = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={"content": "你好"},
    )

    assert response.status_code == 200
    assert "event: error" in response.text
    assert "offline" not in response.text
    saved = client.get(f"/api/conversations/{conversation_id}/messages").json()
    assert [(item["role"], item["status"]) for item in saved] == [
        ("user", "failed"),
        ("assistant", "failed"),
    ]

    test_provider.stream_chat = successful_stream
    retry = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={"content": "新的问题"},
    )
    assert "event: done" in retry.text
    sent_history = test_provider.requests[-1]
    assert sent_history[-1] == {"role": "user", "content": "新的问题"}
    assert all("你好" not in item["content"] for item in sent_history)


def test_closed_stream_is_saved_as_interrupted(
    client, test_provider, make_conversation, test_session_factory
) -> None:
    conversation_id = make_conversation(client)

    with test_session_factory() as session:
        response = send_message(
            conversation_id=UUID(conversation_id),
            body=MessageCreate(content="请开始回答"),
            session=session,
            user_id=LOCAL_USER_ID,
            provider=test_provider,
        )
        stream = response.body_iterator
        underlying_stream = stream.ag_frame.f_locals["iterator"]
        first_event = next(underlying_stream)
        underlying_stream.close()

    assert "event: token" in first_event
    saved = client.get(f"/api/conversations/{conversation_id}/messages").json()
    assert [(item["role"], item["status"]) for item in saved] == [
        ("user", "interrupted"),
        ("assistant", "interrupted"),
    ]
    assert saved[-1]["content"] == "测试"


def test_closed_stream_after_commit_does_not_duplicate_completed_turn(
    client, test_provider, make_conversation, test_session_factory
) -> None:
    conversation_id = make_conversation(client)

    with test_session_factory() as session:
        response = send_message(
            conversation_id=UUID(conversation_id),
            body=MessageCreate(content="完成后再断开"),
            session=session,
            user_id=LOCAL_USER_ID,
            provider=test_provider,
        )
        stream = response.body_iterator
        underlying_stream = stream.ag_frame.f_locals["iterator"]
        next(underlying_stream)
        next(underlying_stream)
        final_event = next(underlying_stream)
        underlying_stream.close()

    assert "event: done" in final_event
    saved = client.get(f"/api/conversations/{conversation_id}/messages").json()
    assert [(item["role"], item["status"]) for item in saved] == [
        ("user", "complete"),
        ("assistant", "complete"),
    ]


def test_only_confirmed_resume_facts_enter_model_context(client, test_provider) -> None:
    imported = client.post(
        "/api/resumes/import",
        json={"title": "主简历", "source_markdown": "# 张三\n\n## 技能\n\n- Python"},
    ).json()
    version_id = imported["versions"][0]["id"]
    conversation_id = client.post("/api/conversations", json={"title": "简历问答"}).json()["id"]

    response = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={"content": "我会什么？"},
    )
    assert "event: done" in response.text
    assert "已确认简历事实" not in test_provider.requests[-1][0]["content"]

    client.post(f"/api/resume-versions/{version_id}/confirm", json={})
    response = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={"content": "我会什么？"},
    )
    assert "event: done" in response.text
    assert "已确认简历事实" in test_provider.requests[-1][0]["content"]


def test_unconfirmed_knowledge_does_not_enter_model_context(client, test_provider) -> None:
    conversation_id = client.post("/api/conversations", json={"title": "知识确认"}).json()["id"]
    item = client.post("/api/knowledge", json={"content": "未确认的个人偏好"}).json()

    client.post(f"/api/conversations/{conversation_id}/messages", json={"content": "你知道什么？"})
    assert "未确认的个人偏好" not in test_provider.requests[-1][0]["content"]

    client.patch(f"/api/knowledge/{item['id']}", json={"confirmed": True})
    client.post(f"/api/conversations/{conversation_id}/messages", json={"content": "你知道什么？"})
    assert "未确认的个人偏好" in test_provider.requests[-1][0]["content"]


def test_confirmed_preferences_enter_model_context(client, test_provider) -> None:
    client.patch(
        "/api/candidate-profile",
        json={"preferences_json": {"target_roles": ["AI 应用开发工程师"], "cities": ["杭州"]}},
    )
    conversation_id = client.post("/api/conversations", json={"title": "偏好问答"}).json()["id"]
    client.post(f"/api/conversations/{conversation_id}/messages", json={"content": "我想找什么工作？"})

    prompt = test_provider.requests[-1][0]["content"]
    assert "AI 应用开发工程师" in prompt
    assert "杭州" in prompt


def test_resume_contacts_and_sensitive_knowledge_are_not_injected(client, test_provider) -> None:
    imported = client.post(
        "/api/resumes/import",
        json={
            "title": "主简历",
            "source_markdown": "# 张三\n\n邮箱：zhangsan@example.com\n\n## 技能\n\n- Python",
        },
    ).json()
    version_id = imported["versions"][0]["id"]
    client.post(f"/api/resume-versions/{version_id}/confirm", json={})
    sensitive = client.post(
        "/api/knowledge",
        json={"content": "高敏资料标记", "sensitivity": "sensitive"},
    ).json()
    client.patch(f"/api/knowledge/{sensitive['id']}", json={"confirmed": True})
    conversation_id = client.post("/api/conversations", json={"title": "隐私检查"}).json()["id"]
    client.post(f"/api/conversations/{conversation_id}/messages", json={"content": "介绍我的背景"})

    prompt = test_provider.requests[-1][0]["content"]
    assert "zhangsan@example.com" not in prompt
    assert "高敏资料标记" not in prompt
    assert "Python" in prompt
