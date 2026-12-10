"""使用临时配置文件和合成模型响应测试管理员接口及请求配置快照。"""

import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from httpx import AsyncClient, MockTransport, Response
from myproject_model_settings import ModelChange, ModelSettingsStore
from test_embedding import fake_provider
from test_service import claims, upload

from myproject_kb import chat
from myproject_kb.__main__ import main
from myproject_kb.model_settings import MODEL_FIELDS

CHAT = "/v1/admin/models/chat"
EMBEDDING = "/v1/admin/models/embedding"
BASE = "https://model.invalid/v1"
KEY = "synthetic-secret"
DRAFT = {"base_url": BASE, "model": "chat-synthetic"}


def save_in_process(path: Path, kind: str) -> None:
    store = ModelSettingsStore(path)
    store.save(MODEL_FIELDS[kind], ModelChange(BASE, kind, KEY))


def test_dotenv_concurrent_updates_preserve_other_entries_and_permissions(tmp_path):
    path = tmp_path / ".env"
    untouched = b'# before\r\nUNRELATED = "line one\r\nline two" # keep\r\n'
    path.write_bytes(
        b"\xef\xbb\xbf" + untouched + b"\r\nexport MYPROJECT_KB_CHAT_MODEL = old-model  # note\r\n"
    )
    if os.name != "nt":
        path.chmod(0o640)
    with ProcessPoolExecutor(max_workers=2) as pool:
        tasks = [pool.submit(save_in_process, path, kind) for kind in MODEL_FIELDS]
        for task in tasks:
            task.result(timeout=20)
    for kind in MODEL_FIELDS:
        assert ModelSettingsStore(path).read(MODEL_FIELDS[kind]).model == kind
    payload = path.read_bytes()
    assert payload.startswith(b"\xef\xbb\xbf" + untouched)
    assert b"\r\n\r\nexport MYPROJECT_KB_CHAT_MODEL = 'chat'  # note\r\n" in payload
    if os.name != "nt":
        assert path.stat().st_mode & 0o777 == 0o640


def test_api_protects_keys_and_saves_independent_drafts(client, monkeypatch):
    writer = claims()
    assert client.get(CHAT).status_code == 401
    assert client.get(CHAT, headers=claims(role="reader")).status_code == 403
    assert client.post(CHAT + "/test", headers=claims(role="reader"), json=DRAFT).status_code == 403
    assert client.get(CHAT, headers=writer).json() == {
        "base_url": "",
        "model": "",
        "has_api_key": False,
        "enabled": False,
    }

    # 故意使用 dotenv 特殊字符，确认值按字面回读且不会插入新条目。
    secret = "synthetic-${OTHER_SETTING}#'\\"
    monkeypatch.setenv("OTHER_SETTING", "should-not-expand")
    payload = dict(DRAFT, api_key=secret, enabled=False)
    response = client.put(CHAT, headers=writer, json=payload)
    assert response.json() == dict(DRAFT, enabled=False, has_api_key=True)
    path = Path(os.environ["MYPROJECT_KB_MODEL_ENV_FILE"])
    assert ModelSettingsStore(path).read(MODEL_FIELDS["chat"]).api_key == secret
    initial = path.read_bytes()

    invalid = client.put(CHAT, headers=writer, json=dict(payload, api_key=[secret]))
    assert invalid.status_code == 422
    assert secret not in invalid.text
    for url in ("http://model.invalid/v1", "https://other.invalid/v1", "https://model.invalid:81"):
        candidate = dict(DRAFT, base_url=url)
        assert client.post(CHAT + "/test", headers=writer, json=candidate).status_code == 422
        assert client.put(CHAT, headers=writer, json=candidate).status_code == 422
    assert path.read_bytes() == initial

    response = client.put(EMBEDDING, headers=writer, json=dict(DRAFT, model="vector-synthetic"))
    assert response.json()["enabled"]
    assert client.get(CHAT, headers=writer).json()["model"] == DRAFT["model"]
    monkeypatch.setenv("MYPROJECT_KB_CHAT_API_KEY", "must-not-fall-back-after-clear")
    response = client.put(CHAT, headers=writer, json=dict(DRAFT, clear_api_key=True, enabled=False))
    assert response.json()["has_api_key"] is False
    assert ModelSettingsStore(path).read(MODEL_FIELDS["chat"]).api_key == ""


def test_probe_uses_draft_without_writing_and_ask_uses_saved_model(client, monkeypatch):
    writer = claims()
    document_text = "报销时限为五天。"
    assert upload(client, "policy.txt", document_text.encode()).status_code == 200
    payload = dict(DRAFT, api_key=KEY, enabled=False)
    assert client.put(CHAT, headers=writer, json=payload).status_code == 200
    path = Path(os.environ["MYPROJECT_KB_MODEL_ENV_FILE"])
    baseline = path.read_bytes()
    calls = []

    def reply(request):
        data = json.loads(request.content)
        calls.append(data)
        assert str(request.url) == BASE + "/chat/completions"
        assert request.headers["Authorization"] == "Bearer " + KEY
        if len(data["messages"]) == 1:
            assert data["messages"] == [{"role": "user", "content": "Reply with OK."}]
            return Response(200, json={"choices": [{"message": {"content": "OK"}}]})
        result = {
            "refused": False,
            "claims": [{"text": document_text, "evidence": [{"id": 1, "quote": "时限为五天"}]}],
        }
        return Response(200, json={"choices": [{"message": {"content": json.dumps(result)}}]})

    monkeypatch.setattr(
        chat, "AsyncClient", lambda **kwargs: AsyncClient(transport=MockTransport(reply), **kwargs)
    )
    draft = dict(DRAFT, model="draft-model")
    assert client.post(CHAT + "/test", headers=writer, json=draft).json()["ok"]
    assert path.read_bytes() == baseline
    assert calls[0]["model"] == "draft-model"
    response = client.post("/v1/ask", headers=writer, json={"question": "报销时限？"})
    assert response.json()["answer_mode"] == "extractive"
    assert len(calls) == 1

    saved = client.put(CHAT, headers=writer, json=dict(DRAFT, enabled=True))
    assert saved.json()["has_api_key"]
    response = client.post("/v1/ask", headers=writer, json={"question": "报销时限？"})
    assert response.json()["answer_mode"] == "generated"
    assert calls[1]["model"] == DRAFT["model"]

    def redirect(request):
        assert str(request.url) == BASE + "/chat/completions"
        return Response(307, headers={"Location": "https://other.invalid/receive"})

    monkeypatch.setattr(
        chat,
        "AsyncClient",
        lambda **kwargs: AsyncClient(transport=MockTransport(redirect), **kwargs),
    )
    probe = client.post(CHAT + "/test", headers=writer, json=DRAFT)
    assert probe.status_code == 200 and not probe.json()["ok"]


def test_embedding_reads_new_configuration_after_app_start(client, monkeypatch):
    writer = claims()
    calls = []

    def vector(text, _):
        calls.append(text)
        return [1, 0]

    fake_provider(monkeypatch, vector)
    draft = {"base_url": BASE, "model": "vector-synthetic", "enabled": False}
    assert client.post(EMBEDDING + "/test", headers=writer, json=draft).json()["ok"]
    assert not Path(os.environ["MYPROJECT_KB_MODEL_ENV_FILE"]).exists()
    assert client.put(EMBEDDING, headers=writer, json=dict(draft, enabled=True)).status_code == 200
    assert upload(client, "embedding.txt", "报销时限为五天。".encode()).status_code == 200
    assert (
        client.post("/v1/ask", headers=writer, json={"question": "报销时限？"}).status_code == 200
    )
    assert calls == ["连接测试", "报销时限为五天。", "报销时限？"]

    assert client.put(EMBEDDING, headers=writer, json=draft).status_code == 200
    assert upload(client, "disabled.txt", "不提交向量。".encode()).status_code == 200
    assert len(calls) == 3


def test_backfill_command_reads_saved_embedding(client, database, monkeypatch, capsys):
    writer = claims()
    assert upload(client, "existing.txt", "旧资料。".encode()).status_code == 200
    requests = fake_provider(monkeypatch, lambda *_: [1, 0])
    response = client.put(
        EMBEDDING, headers=writer, json={"base_url": BASE, "model": "vector-cli", "api_key": KEY}
    )
    assert response.status_code == 200
    monkeypatch.setattr("myproject_kb.__main__.configured_database", lambda: database)
    monkeypatch.setattr(sys, "argv", ["myproject_kb", "backfill-embeddings"])
    main()
    assert capsys.readouterr().out.strip() == "新增嵌入索引片段数：1"
    assert requests[0][1] == {"model": "vector-cli", "input": ["旧资料。"]}
    assert requests[0][0].get_header("Authorization") == "Bearer " + KEY
