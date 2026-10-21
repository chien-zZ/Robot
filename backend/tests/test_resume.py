from uuid import UUID

from app.chat import ModelProviderError
from app.main import current_user_id
from app.models import User
from app.resume_parser import parse_markdown_resume, parse_markdown_resume_with_model


RESUME_MARKDOWN = """# 张三

邮箱：zhangsan@example.com
地点：上海

## 个人简介

专注大模型应用开发。

## 技能

- Python
- FastAPI
- Qwen3

## 项目经历

- JobPilot：实现多会话求职助手。

## 教育经历

- 某大学 计算机科学
"""


def test_markdown_resume_parser_extracts_sections_and_notes() -> None:
    parsed = parse_markdown_resume(RESUME_MARKDOWN)

    assert parsed["basics"]["name"] == "张三"
    assert parsed["basics"]["email"] == "zhangsan@example.com"
    assert parsed["skills"] == ["Python", "FastAPI", "Qwen3"]
    assert parsed["projects"] == ["JobPilot：实现多会话求职助手。"]
    assert parsed["parser_notes"] == []


def test_model_resume_extraction_is_unconfirmed_and_keeps_evidence() -> None:
    parsed, parser_name = parse_markdown_resume_with_model(
        RESUME_MARKDOWN,
        lambda messages: {
            "basics": {"name": "张三"},
            "skills": ["Python"],
            "field_evidence": {"skills": ["- Python"]},
        },
    )

    assert parser_name == "openai-compatible-json-v1"
    assert parsed["skills"] == ["Python"]
    assert parsed["field_evidence"]["skills"] == ["- Python"]
    assert "待用户逐项核对" in parsed["parser_notes"][0]


def test_model_resume_extraction_falls_back_without_losing_original_text() -> None:
    def unavailable(messages):
        raise ModelProviderError("endpoint unavailable")

    parsed, parser_name = parse_markdown_resume_with_model(RESUME_MARKDOWN, unavailable)

    assert parser_name == "markdown-headings-v1"
    assert parsed["basics"]["name"] == "张三"
    assert any("模型解析不可用" in note for note in parsed["parser_notes"])


def test_fallback_parser_does_not_treat_document_title_as_name() -> None:
    parsed = parse_markdown_resume("# 个人简历\n\n## 基本信息\n\n姓名：李四\n")
    assert parsed["basics"]["name"] == "李四"


def test_resume_title_cannot_be_blank(client) -> None:
    response = client.post(
        "/api/resumes/import",
        json={"title": "   ", "source_markdown": RESUME_MARKDOWN},
    )
    assert response.status_code == 422


def test_resume_import_requires_confirmation_before_current_version(client) -> None:
    imported = client.post(
        "/api/resumes/import",
        json={"title": "主简历", "source_markdown": RESUME_MARKDOWN},
    )
    assert imported.status_code == 201
    resume = imported.json()
    version = resume["versions"][0]
    assert version["status"] == "pending_confirmation"
    assert resume["current_version_id"] is None

    cannot_use = client.post(f"/api/resume-versions/{version['id']}/use")
    assert cannot_use.status_code == 409

    confirmed = client.post(
        f"/api/resume-versions/{version['id']}/confirm",
        json={"structured_json": {"basics": {"name": "张三"}, "skills": ["Python"]}},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["status"] == "confirmed"

    resumes = client.get("/api/resumes").json()
    assert resumes[0]["current_version_id"] == version["id"]


def test_knowledge_requires_explicit_confirmation(client) -> None:
    created = client.post(
        "/api/knowledge",
        json={"content": "我可以使用 Python 开发后端", "source": "manual"},
    )
    assert created.status_code == 201
    item = created.json()
    assert item["confirmed"] is False
    assert client.get("/api/knowledge?confirmed_only=true").json() == []

    confirmed = client.patch(f"/api/knowledge/{item['id']}", json={"confirmed": True})
    assert confirmed.status_code == 200
    assert confirmed.json()["confirmed"] is True
    assert len(client.get("/api/knowledge?confirmed_only=true").json()) == 1

    edited = client.patch(
        f"/api/knowledge/{item['id']}",
        json={"content": "修改后的事实，即使同次请求确认也需要再次复核", "confirmed": True},
    )
    assert edited.status_code == 200
    assert edited.json()["confirmed"] is False


def test_resume_resources_are_scoped_to_current_user(client, test_session_factory) -> None:
    imported = client.post(
        "/api/resumes/import",
        json={"title": "私有简历", "source_markdown": RESUME_MARKDOWN},
    ).json()
    resume_id = imported["id"]
    other_user_id = UUID("00000000-0000-4000-8000-000000000002")
    with test_session_factory() as session:
        session.add(User(id=other_user_id, email="other-resume@example.test"))
        session.commit()

    client.app.dependency_overrides[current_user_id] = lambda: other_user_id
    assert client.get("/api/resumes").json() == []
    assert client.get(f"/api/resumes/{resume_id}/versions").status_code == 404
    client.app.dependency_overrides.pop(current_user_id, None)
