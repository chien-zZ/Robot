from conftest import TOKEN


def headers(principal: str = "robot-admin", role: str = "writer", workspace: str = "robot-chat") -> dict:
    return {
        "Authorization": f"Bearer {TOKEN}",
        "X-KB-Workspace": workspace,
        "X-KB-Principal": principal,
        "X-KB-Role": role,
    }


def test_list_and_rename_folder(client) -> None:
    admin = headers()
    first = client.post("/v1/folders", json={"name": "规章制度"}, headers=admin)
    assert first.status_code == 201
    second = client.post("/v1/folders", json={"name": "培训资料"}, headers=admin)
    assert second.status_code == 201
    child = client.post(
        "/v1/folders",
        json={"name": "差旅规范", "parent_id": first.json()["id"]},
        headers=admin,
    )
    assert child.status_code == 201

    listed = client.get("/v1/folders", headers=admin)
    assert listed.status_code == 200
    assert {item["name"] for item in listed.json()} == {"规章制度", "培训资料", "差旅规范"}

    renamed = client.patch(
        f"/v1/folders/{first.json()['id']}",
        json={"name": "公司制度"},
        headers=admin,
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "公司制度"

    conflict = client.patch(
        f"/v1/folders/{second.json()['id']}",
        json={"name": "公司制度"},
        headers=admin,
    )
    assert conflict.status_code == 409


def test_delete_folder_preview_and_cascade(client) -> None:
    admin = headers()
    parent = client.post("/v1/folders", json={"name": "人事制度"}, headers=admin).json()
    child = client.post(
        "/v1/folders",
        json={"name": "入职流程", "parent_id": parent["id"]},
        headers=admin,
    ).json()
    root_doc = client.post(
        "/v1/documents",
        params={"filename": "总则.md", "visibility": "workspace", "folder_id": parent["id"]},
        content="# 总则\n\n员工手册总则。".encode("utf-8"),
        headers=admin,
    )
    assert root_doc.status_code == 200
    child_doc = client.post(
        "/v1/documents",
        params={"filename": "新员工指引.md", "visibility": "workspace", "folder_id": child["id"]},
        content="# 入职\n\n第一天需要办理门禁卡。".encode("utf-8"),
        headers=admin,
    )
    assert child_doc.status_code == 200

    preview = client.get(f"/v1/folders/{parent['id']}/delete-preview", headers=admin)
    assert preview.status_code == 200
    payload = preview.json()
    assert payload["folder"]["name"] == "人事制度"
    assert payload["subfolder_count"] == 1
    assert payload["document_count"] == 2
    assert payload["blocked_count"] == 0
    assert [doc["filename"] for doc in payload["documents"]] == ["总则.md", "新员工指引.md"]
    assert payload["documents"][1]["folder_path"] == ["入职流程"]

    deleted = client.delete(f"/v1/folders/{parent['id']}", headers=admin)
    assert deleted.status_code == 204
    assert deleted.headers["X-KB-Trace-Cleanup"] in {"complete", "pending"}

    library = client.get("/v1/library", headers=admin)
    assert library.status_code == 200
    assert library.json()["folders"] == []
    assert library.json()["documents"] == []

    evidence = client.post(
        "/v1/evidence",
        json={"question": "门禁卡"},
        headers=headers(principal="robot-reader", role="reader"),
    )
    assert evidence.status_code == 200
    assert evidence.json()["citations"] == []


def test_delete_folder_blocks_foreign_owner_documents(client) -> None:
    admin = headers("robot-admin", "writer")
    other = headers("other-writer", "writer")
    folder = client.post("/v1/folders", json={"name": "共享目录"}, headers=admin).json()
    uploaded = client.post(
        "/v1/documents",
        params={"filename": "他人文档.md", "visibility": "workspace", "folder_id": folder["id"]},
        content="# 他人\n\n内容。".encode("utf-8"),
        headers=other,
    )
    assert uploaded.status_code == 200

    preview = client.get(f"/v1/folders/{folder['id']}/delete-preview", headers=admin)
    assert preview.status_code == 200
    assert preview.json()["blocked_count"] == 1
    assert preview.json()["documents"] == []

    deleted = client.delete(f"/v1/folders/{folder['id']}", headers=admin)
    assert deleted.status_code == 403
