"""用同一套合成资料检查缩小问答范围后保留的引用。"""

import json
from pathlib import Path

import pytest
from psycopg.errors import SerializationFailure
from test_service import claims, upload

from myproject_kb import library_routes

DATASETS = Path(__file__).resolve().parent / "datasets"
CASES = json.loads((DATASETS / "knowledge-scope-evaluation.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
def test_scope_evaluation(client, case):
    """每种范围都核对确切文档和段号，拒答场景另用相邻段证明依据确实存在。"""
    sample = json.loads((DATASETS / "knowledge.json").read_text(encoding="utf-8"))["scopedChunk"]
    folder = client.post("/v1/folders", json={"name": "合成封条记录"}, headers=claims())
    assert folder.status_code == 201
    folder_id = folder.json()["id"]
    chapters = sample["chapters"]
    book = "\n".join(f"# {chapter['heading']}\n{chapter['text']}" for chapter in chapters)
    docs = {}
    # 根目录副本、本层副本以及同层的私有副本都有相同主题，不能按文件名判定引用。
    for key, location, content, visibility in [
        ("selected", folder_id, book, "workspace"),
        ("rootCopy", None, chapters[0]["text"], "workspace"),
        ("folderCopy", folder_id, chapters[3]["text"], "workspace"),
        ("privateCopy", folder_id, book, "private"),
    ]:
        response = upload(
            client, sample["filename"], content.encode(), visibility=visibility, folder_id=location
        )
        assert response.status_code == 200, f"scope upload {key}: {response.json().get('detail')}"
        docs[key] = response.json()["id"]

    scope = dict(case["scope"])
    if scope.get("folder_id") == "folder":
        scope["folder_id"] = folder_id
    if "document_id" in scope:
        scope["document_id"] = docs[scope["document_id"]]
    response = client.post(
        "/v1/ask",
        headers=claims(principal="scope-reader", role="reader"),
        json={"question": sample[case["question"]], **scope},
    )
    assert response.status_code == 200
    result = response.json()
    citations = result["citations"]
    expected = [(docs[key], ordinal) for key, ordinal in case["expected"]]
    assert sorted((item["document_id"], item["ordinal"]) for item in citations) == sorted(expected)
    assert result["answer_mode"] == "extractive"
    assert result["refused"] is (not expected)
    if expected:
        assert result["answer"] == "\n\n".join(item["text"] for item in citations)
    else:
        assert result["answer"] == "这段原文中未找到依据"


def test_upload_503_keeps_safe_database_diagnostics(client, monkeypatch, caplog):
    def fail(*args):
        raise SerializationFailure("synthetic private payload")

    monkeypatch.setattr(library_routes, "ingest", fail)
    response = upload(client, "scope.md", b"synthetic private payload")
    assert response.status_code == 503
    assert response.json() == {"detail": "Knowledge base unavailable"}
    assert "category=SerializationFailure sqlstate=40001" in caplog.text
    assert "synthetic private payload" not in caplog.text
