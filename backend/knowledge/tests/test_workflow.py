import hashlib
import json

from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo
from langchain_core.tracers.langchain import LangChainTracer

from myproject_kb.api import Caller, create_app, ingest, replace_document
from myproject_kb.db import write_transaction
from myproject_kb.workflow import run_workflow, visible_evidence

ACL = ("workspace-a", "reader-a")
REQUEST = "请根据报销审批时限，整理一份处理方案"
SOURCE = (
    "# 报销审批时限\n"
    "先登记报销单。再在五个工作日内复核。若发票缺失，须退回申请。复核通过后归档。\n"
    "# 其他制度\n"
    "提交办公用品申请。"
)


def test_workflow_derives_ordered_steps_and_disables_external_tracing(database, monkeypatch):
    traces = []
    monkeypatch.setenv("LANGSMITH_TRACING", "true")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "true")
    monkeypatch.setattr(LangChainTracer, "_persist_run", lambda _, run: traces.append(run))
    document = ingest(
        database, Caller(*ACL, "writer"), "synthetic-policy.md", "workspace", SOURCE.encode()
    )
    steps = []
    result = run_workflow(REQUEST, database, ACL, lambda *step: steps.append(step))
    assert result["status"] == "completed"
    assert result["query"] == "报销审批时限"
    assert steps == [
        (sequence, node, "ok")
        for sequence, node in enumerate(
            ("prepare", "retrieve", "assess", "draft", "verify", "finalize"), 1
        )
    ]
    assert result["plan"] == [
        "按依据 1 执行：先登记报销单。",
        "按依据 1 执行：再在五个工作日内复核。",
        "按依据 1 执行：若发票缺失，须退回申请。",
        "按依据 1 执行：复核通过后归档。",
        "通用核对建议：逐项核对执行结果和引用依据，记录实际处理情况。",
    ]
    assert [item["document_id"] for item in result["references"]] == [document["id"]]
    assert not traces


def test_workflow_acl_change_hides_evidence(database):
    document = ingest(
        database,
        Caller(ACL[0], "owner", "writer"),
        "synthetic-policy.md",
        "workspace",
        SOURCE.encode(),
    )
    result = run_workflow(REQUEST, database, ACL, lambda *_: None)
    assert result["status"] == "completed"
    with write_transaction(database) as db:
        db.execute(
            "UPDATE documents SET visibility = 'private', acl_scope = 'owner' WHERE id = %s",
            (document["id"],),
        )
    assert visible_evidence(database, ACL, result["references"]) is None
    assert visible_evidence(database, (ACL[0], "owner"), result["references"])


def test_workflow_keeps_references_after_rename_and_hides_them_after_replace(database):
    owner = Caller(*ACL, "writer")
    document = ingest(database, owner, "synthetic-policy.md", "workspace", SOURCE.encode())
    document_id = document["id"]
    result = run_workflow(REQUEST, database, ACL, lambda *_: None)
    assert result["status"] == "completed"
    references = result["references"]
    root_evidence = visible_evidence(database, ACL, references)
    assert root_evidence[0]["folder_path"] == []
    # 分类和章节元数据不改变历史引用的原文指纹。
    legacy_payload = {
        key: value
        for key, value in root_evidence[0].items()
        if key not in {"folder_path", "section_path"}
    }
    assert references == [
        {
            "document_id": document_id,
            "ordinal": legacy_payload["ordinal"],
            "fingerprint": hashlib.sha256(
                json.dumps(legacy_payload, sort_keys=True).encode("utf-8")
            ).hexdigest(),
        }
    ]

    token = "synthetic-service-token-only"
    headers = {
        "Authorization": f"Bearer {token}",
        "X-KB-Workspace": owner.workspace,
        "X-KB-Principal": owner.principal,
        "X-KB-Role": owner.role,
    }
    with TestClient(create_app(database, token)) as client:
        folder = client.post("/v1/folders", json={"name": "合成目录"}, headers=headers).json()
        edited = client.patch(
            f"/v1/documents/{document_id}",
            json={"name": "报销制度", "folder_id": folder["id"]},
            headers=headers,
        )
        assert edited.status_code == 200
    assert visible_evidence(database, ACL, references) == [
        {**root_evidence[0], "folder_path": ["合成目录"]}
    ]

    new_document = replace_document(
        database,
        owner,
        document_id,
        "synthetic-policy.md",
        SOURCE.replace("五个", "六个").encode(),
    )
    assert new_document["id"] != document_id
    assert visible_evidence(database, ACL, references) is None


def test_workflow_branches_are_distinct(database):
    steps = []
    missing = run_workflow(REQUEST, database, ACL, lambda *step: steps.append(step))
    assert missing["status"] == "insufficient_evidence"
    assert missing["plan"] is None
    assert missing["references"] == []
    assert steps == [
        (1, "prepare", "ok"),
        (2, "retrieve", "ok"),
        (3, "assess", "insufficient_evidence"),
        (4, "insufficient", "insufficient_evidence"),
    ]

    steps.clear()
    broken = run_workflow(
        REQUEST, make_conninfo(database, dbname="unprovisioned_workflow_test"), ACL, lambda *step: steps.append(step)
    )
    assert broken["status"] == "tool_error"
    assert broken["plan"] is None
    assert broken["references"] == []
    assert steps == [
        (1, "prepare", "ok"),
        (2, "retrieve", "tool_error"),
        (3, "tool_error", "tool_error"),
    ]


def test_run_api_uses_managed_database_and_preserves_ownership(database):
    token = "synthetic-service-token-only"
    headers = {
        "Authorization": f"Bearer {token}",
        "X-KB-Workspace": ACL[0],
        "X-KB-Principal": ACL[1],
        "X-KB-Role": "reader",
    }
    with TestClient(create_app(database, token)) as app:
        assert app.get("/v1/runs").status_code == 401
        assert app.get("/v1/runs", headers=headers).json() == {"runs": []}
        result = app.post("/v1/runs", headers=headers, json={"request": REQUEST})
        assert result.status_code == 201, result.text
        run = result.json()
        assert run["status"] == "insufficient_evidence"
    with TestClient(create_app(database, token)) as restarted:
        resource = f"/v1/runs/{run['id']}"
        assert restarted.get(resource, headers=headers).json() == run
        for identity in ({"X-KB-Workspace": "other"}, {"X-KB-Principal": "other"}):
            foreign = {**headers, **identity}
            assert restarted.get(resource, headers=foreign).status_code == 404
            assert restarted.get("/v1/runs", headers=foreign).json() == {"runs": []}
