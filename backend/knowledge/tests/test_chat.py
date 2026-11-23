"""使用合成资料和替身模型验证生成问答及引用边界。"""

import json

import pytest
from anyio import sleep_forever, to_thread
from conftest import TOKEN
from fastapi.testclient import TestClient
from httpx import AsyncClient, MockTransport, Response
from test_service import claims, upload

from myproject_kb import chat
from myproject_kb.api import create_app

QUESTION = "报销时限？"
TEXT = "报销时限为五天。"


@pytest.fixture
def model_client(database, monkeypatch):
    monkeypatch.setenv("MYPROJECT_KB_CHAT_BASE_URL", "https://model.invalid/v1/")
    monkeypatch.setenv("MYPROJECT_KB_CHAT_MODEL", "synthetic-model")
    monkeypatch.setenv("MYPROJECT_KB_CHAT_API_KEY", "synthetic-key")
    with TestClient(create_app(database, TOKEN)) as client:
        yield client


def mock_model(monkeypatch, callback):
    async def reply(request):
        assert str(request.url) == "https://model.invalid/v1/chat/completions"
        assert request.headers["Authorization"] == "Bearer synthetic-key"
        body = json.loads(request.content)
        assert body["model"] == "synthetic-model"
        assert "tools" not in body
        message = json.loads(body["messages"][1]["content"])
        result = await to_thread.run_sync(callback, message)
        return Response(200, json={"choices": [{"message": {"content": json.dumps(result)}}]})

    monkeypatch.setattr(
        chat, "AsyncClient", lambda **kwargs: AsyncClient(transport=MockTransport(reply), **kwargs)
    )


def ask_model(client):
    return client.post("/v1/ask", headers=claims(role="reader"), json={"question": QUESTION})


def accepted(id_=1, quote="时限为五天", text="应在五天内办理。"):
    return {
        "refused": False,
        "claims": [{"text": text, "evidence": [{"id": id_, "quote": quote}]}],
    }


def test_chat_only_reads_visible_evidence_and_renumbers_actual_citation(model_client, monkeypatch):
    upload(model_client, "first.txt", "报销时限见本制度。".encode())
    actual = upload(model_client, "second.txt", "财务部规定报销时限为五天。".encode()).json()["id"]
    upload(model_client, "secret.txt", TEXT.encode(), claims(principal="bob"), visibility="private")
    upload(model_client, "other.txt", TEXT.encode(), claims(workspace="different"))

    def reply(message):
        assert message == {
            "question": QUESTION,
            "evidence": [
                {"id": 1, "text": "报销时限见本制度。"},
                {"id": 2, "text": "财务部规定报销时限为五天。"},
            ],
        }
        return accepted(2)

    mock_model(monkeypatch, reply)
    response = ask_model(model_client)
    assert response.status_code == 200
    result = response.json()
    assert not result["refused"]
    assert result["answer"] == "应在五天内办理。 [1]"
    assert result["answer_mode"] == "generated"
    citation = result["citations"][0]
    assert len(result["citations"]) == 1
    assert citation["document_id"] == actual
    assert model_client.get(citation["url"], headers=claims()).json() == citation


@pytest.mark.parametrize("chunk_scope", [False, True])
def test_chat_receives_only_selected_document_or_chunk(model_client, monkeypatch, chunk_scope):
    """两份可读制度存在冲突时，模型输入和最终引用都只能来自所选版本。"""
    upload(model_client, "old.txt", "报销时限为三天。".encode())
    source = "新版规定报销时限为五天。"
    if chunk_scope:
        source = f"# 新规\n{source}"
        content = f"# 档案\n旧版报销时限为三天。\n{source}"
    else:
        content = source
    target = upload(model_client, "current.md", content.encode(), visibility="private").json()["id"]
    parent = model_client.post("/v1/folders", headers=claims(), json={"name": "财务"}).json()["id"]
    folder = model_client.post(
        "/v1/folders", headers=claims(), json={"name": "报销", "parent_id": parent}
    ).json()["id"]

    def reply(message):
        expected = {"id": 1, "text": source}
        if chunk_scope:
            expected["section_path"] = ["新规"]
        assert message["evidence"] == [expected]
        assert (
            model_client.patch(
                f"/v1/documents/{target}", headers=claims(), json={"folder_id": folder}
            ).status_code
            == 200
        )
        return accepted()

    mock_model(monkeypatch, reply)
    payload = {"question": QUESTION, "document_id": target}
    if chunk_scope:
        payload["chunk_ordinal"] = 2
        assert (
            model_client.post(
                "/v1/ask", headers=claims(principal="other", role="reader"), json=payload
            ).status_code
            == 404
        )
        assert (
            model_client.post(
                "/v1/ask", headers=claims(), json={**payload, "chunk_ordinal": 3}
            ).status_code
            == 404
        )
    response = model_client.post("/v1/ask", headers=claims(role="reader"), json=payload)
    assert response.status_code == 200
    assert response.json()["answer"] == "应在五天内办理。 [1]"
    assert [item["document_id"] for item in response.json()["citations"]] == [target]
    assert response.json()["citations"][0]["folder_path"] == ["财务", "报销"]
    assert response.json()["citations"][0]["ordinal"] == (2 if chunk_scope else 1)


@pytest.mark.parametrize(
    "result",
    [
        accepted(900),
        accepted(quote="时限为三天"),
        accepted(text="五天 [12]"),
        {"refused": False, "claims": [{"text": "五天。", "evidence": []}]},
    ],
)
def test_chat_rejects_unsupported_or_fabricated_citations(model_client, monkeypatch, result):
    upload(model_client, "policy.txt", TEXT.encode())
    mock_model(monkeypatch, lambda _: result)
    response = ask_model(model_client)
    assert response.status_code == 503
    assert response.json() == {"detail": "Answer model temporarily unavailable"}


def test_chat_outage_is_reported_without_falling_back(model_client, monkeypatch):
    upload(model_client, "policy.txt", TEXT.encode())

    def fail(_):
        raise TimeoutError("synthetic detail")

    mock_model(monkeypatch, fail)
    response = ask_model(model_client)
    assert response.status_code == 503
    assert response.json() == {"detail": "Answer model temporarily unavailable"}


def test_chat_deadline_cancels_network_wait(model_client, monkeypatch):
    upload(model_client, "policy.txt", TEXT.encode())

    async def wait_for_model(_):
        await sleep_forever()

    monkeypatch.setattr(chat, "CHAT_DEADLINE_SECONDS", 0.05)
    monkeypatch.setattr(
        chat,
        "AsyncClient",
        lambda **kwargs: AsyncClient(transport=MockTransport(wait_for_model), **kwargs),
    )
    response = ask_model(model_client)
    assert response.status_code == 503
    assert response.json() == {"detail": "Answer model temporarily unavailable"}


def test_chat_without_evidence_skips_model_and_allows_model_to_refuse(model_client, monkeypatch):
    calls = []

    def reply(message):
        calls.append(message)
        return {"refused": True, "claims": []}

    mock_model(monkeypatch, reply)
    expected = {
        "answer": "知识库中未找到依据",
        "refused": True,
        "citations": [],
        "answer_mode": "generated",
    }
    assert ask_model(model_client).json() == expected
    assert not calls
    upload(model_client, "policy.txt", TEXT.encode())
    assert ask_model(model_client).json() == expected
    assert len(calls) == 1


@pytest.mark.parametrize("chunk_scope", [False, True])
def test_chat_rechecks_deleted_document_after_generation(model_client, monkeypatch, chunk_scope):
    doc_id = upload(model_client, "policy.txt", TEXT.encode()).json()["id"]

    def reply(_):
        assert model_client.delete(f"/v1/documents/{doc_id}", headers=claims()).status_code == 204
        return accepted()

    mock_model(monkeypatch, reply)
    if chunk_scope:
        response = model_client.post(
            "/v1/ask",
            headers=claims(role="reader"),
            json={"question": QUESTION, "document_id": doc_id, "chunk_ordinal": 1},
        )
        assert response.status_code == 404
    else:
        result = ask_model(model_client).json()
        assert result["refused"]
        assert result["citations"] == []


def test_folder_chat_rechecks_even_uncited_documents_after_move(model_client, monkeypatch):
    """外部模型看到的同层资料在生成中被移走，即使未引用该份，也要拒答。"""
    folder = model_client.post("/v1/folders", headers=claims(), json={"name": "制度"}).json()["id"]
    upload(model_client, "policy.txt", TEXT.encode(), folder_id=folder)
    other = "财务部规定报销时限为两天。"
    moved = upload(model_client, "other.txt", other.encode(), folder_id=folder).json()["id"]
    upload(model_client, "root.txt", "报销时限为十天。".encode())

    def reply(message):
        assert [item["text"] for item in message["evidence"]] == [TEXT, other]
        assert (
            model_client.patch(
                f"/v1/documents/{moved}", headers=claims(), json={"folder_id": None}
            ).status_code
            == 200
        )
        return accepted()

    mock_model(monkeypatch, reply)
    result = model_client.post(
        "/v1/ask",
        headers=claims(role="reader"),
        json={"question": QUESTION, "folder_id": folder},
    )
    assert result.status_code == 200
    assert result.json() == {
        "refused": True,
        "answer": "当前分类中未找到依据",
        "citations": [],
        "answer_mode": "generated",
    }
