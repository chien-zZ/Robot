import io
import psycopg
import zipfile
from uuid import uuid4
import pytest
from conftest import TOKEN
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from disposable_postgres import migrate
from myproject_kb.api import create_app


def claims(workspace="office", principal="alice", role="writer"):
    return {
        "Authorization": f"Bearer {TOKEN}",
        "X-KB-Workspace": workspace,
        "X-KB-Principal": principal,
        "X-KB-Role": role,
    }


def upload(client, filename, content, headers=None, visibility="workspace", folder_id=None):
    params = {"filename": filename, "visibility": visibility}
    if folder_id is not None:
        params["folder_id"] = folder_id
    return client.post(
        "/v1/documents",
        params=params,
        content=content,
        headers=headers if headers is not None else claims(),
    )


def test_robot_evidence_contains_only_shared_matching_sources(client):
    workspace = "robot-chat"
    for name, owner, scope in (("internal", "writer", "private"), ("manual", "writer", "workspace")):
        result = upload(client, name + ".txt", f"{name} 审批时限为七天。".encode(), claims(workspace, owner), scope)
        assert result.status_code == 200
    reader = claims(workspace, "robot-reader", "reader")
    response = client.post("/v1/evidence", headers=reader, json={"question": "审批时限"})
    assert response.status_code == 200
    assert [citation["filename"] for citation in response.json()["citations"]] == ["manual.txt"]
    assert client.post("/v1/evidence", json={"question": "审批时限"}).status_code == 401


def test_document_location_tracks_current_folder_and_read_access(client):
    folder_id = client.post("/v1/folders", json={"name": "采购"}, headers=claims()).json()["id"]
    document_id = upload(
        client, "shared.txt", b"Example purchase policy.", folder_id=folder_id
    ).json()["id"]
    private_id = upload(
        client, "private.txt", b"Private purchase policy.", visibility="private"
    ).json()["id"]
    document_url = f"/v1/documents/{document_id}"
    location_url = document_url + "/location"
    reader = claims(principal="bob", role="reader")
    response = client.get(location_url, headers=reader)
    assert response.status_code == 200
    assert response.json() == {"folder_id": folder_id}
    assert response.headers["cache-control"] == "no-store"

    assert client.patch(document_url, headers=claims(), json={"folder_id": None}).status_code == 200
    assert client.get(location_url, headers=reader).json() == {"folder_id": None}
    assert client.get(location_url).status_code == 401
    assert client.get(
        f"/v1/documents/{private_id}/location", headers=claims(role="reader")
    ).json() == {"folder_id": None}

    missing = client.get(f"/v1/documents/{uuid4().hex}/location", headers=reader)
    assert missing.status_code == 404
    assert missing.headers["cache-control"] == "no-store"
    for response in (
        client.get(f"/v1/documents/{private_id}/location", headers=reader),
        client.get(location_url, headers=claims(workspace="other")),
    ):
        assert response.status_code == 404
        assert response.json() == missing.json()
    assert client.delete(document_url, headers=claims()).status_code == 204
    deleted = client.get(location_url, headers=reader)
    assert deleted.status_code == 404
    assert deleted.json() == missing.json()


def test_chunk_preview_returns_first_fragments_and_respects_read_access(client):
    """预览按片段顺序读取，少量片段、既有列表和文档权限均按原契约处理。"""
    content = "\n\n".join(f"# 第{index}章\n\n第{index}章正文。" for index in range(1, 5))
    uploaded = upload(client, "preview.md", content.encode())
    assert uploaded.status_code == 200
    document_url = f"/v1/documents/{uploaded.json()['id']}"
    chunks_url = document_url + "/chunks"
    reader = claims(principal="bob", role="reader")

    full = client.get(chunks_url, headers=reader)
    assert full.status_code == 200
    assert [row["ordinal"] for row in full.json()] == [1, 2, 3, 4]
    for limit in (1, 2, 3):
        preview = client.get(chunks_url, params={"limit": limit}, headers=reader)
        assert preview.status_code == 200
        assert preview.json() == full.json()[:limit]
        assert [row["text"].splitlines()[0] for row in preview.json()] == [
            f"# 第{index}章" for index in range(1, limit + 1)
        ]
    for invalid in ("", "0", "4", "1.5", "all"):
        assert client.get(chunks_url, params={"limit": invalid}, headers=reader).status_code == 422

    short = upload(client, "short.txt", b"One short fragment.", visibility="private")
    assert short.status_code == 200
    short_chunks = f"/v1/documents/{short.json()['id']}/chunks"
    short_preview = client.get(short_chunks, params={"limit": 3}, headers=claims())
    assert short_preview.status_code == 200
    assert [row["text"] for row in short_preview.json()] == ["One short fragment."]
    denied = client.get(short_chunks, params={"limit": 3}, headers=reader)
    assert denied.status_code == 404
    assert client.get(chunks_url, params={"limit": 3}).status_code == 401

    assert client.delete(document_url, headers=claims()).status_code == 204
    deleted = client.get(chunks_url, params={"limit": 3}, headers=reader)
    assert deleted.status_code == 404
    assert deleted.json() == denied.json()


def test_document_chunk_pages_end_without_gaps_or_duplicates(client):
    """每批最多三个，末页恰好满时也不提供下一页游标。"""
    markdown = "\n\n".join(f"# 第{index}章\n\n第{index}章正文。" for index in range(1, 7))
    document_id = upload(client, "pages.md", markdown.encode()).json()["id"]
    url = f"/v1/documents/{document_id}/chunks"
    reader = claims(principal="bob", role="reader")
    first = client.get(f"{url}/page", headers=reader)
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    assert [row["ordinal"] for row in first.json()["chunks"]] == [1, 2, 3]
    cursor = first.json()["next_cursor"]
    assert isinstance(cursor, str)

    second = client.get(f"{url}/page", params={"cursor": cursor}, headers=reader)
    assert second.status_code == 200
    assert [row["ordinal"] for row in second.json()["chunks"]] == [4, 5, 6]
    assert second.json()["next_cursor"] is None
    assert (
        first.json()["chunks"] + second.json()["chunks"] == client.get(url, headers=reader).json()
    )


def test_document_chunk_cursor_cannot_cross_versions_or_access_boundaries(client):
    """每批重新核验读权限，替换或删除后旧地址仍遵守 404 契约。"""
    markdown = "\n\n".join(f"# 第{index}章\n\n第{index}章正文。" for index in range(1, 5))
    document_id = upload(client, "private.md", markdown.encode(), visibility="private").json()["id"]
    doc_url = f"/v1/documents/{document_id}"
    page_url = f"{doc_url}/chunks/page"
    first = client.get(page_url, headers=claims())
    cursor = first.json()["next_cursor"]
    assert isinstance(cursor, str)
    query = {"cursor": cursor}

    assert client.get(page_url, params=query).status_code == 401
    for identity in (claims(principal="bob", role="reader"), claims(workspace="other")):
        assert client.get(page_url, params=query, headers=identity).status_code == 404
    assert client.get(page_url, params={"cursor": "invalid"}, headers=claims()).status_code == 422
    assert client.patch(doc_url, json={"name": "已改名"}, headers=claims()).status_code == 200
    second = client.get(page_url, params=query, headers=claims())
    assert second.status_code == 200
    assert [row["ordinal"] for row in second.json()["chunks"]] == [4]
    assert second.json()["next_cursor"] is None

    replaced = client.put(
        doc_url,
        params={"filename": "new.md"},
        content=(markdown + "\n\n修改后的内容。").encode(),
        headers=claims(),
    )
    assert replaced.status_code == 200
    new_doc_url = f"/v1/documents/{replaced.json()['id']}"
    new_page_url = f"{new_doc_url}/chunks/page"
    assert client.get(page_url, params=query, headers=claims()).status_code == 404
    assert client.get(new_page_url, params=query, headers=claims()).status_code == 422
    new_first = client.get(new_page_url, headers=claims())
    new_cursor = new_first.json()["next_cursor"]
    assert isinstance(new_cursor, str)
    assert new_cursor != cursor
    assert client.delete(new_doc_url, headers=claims()).status_code == 204
    deleted = client.get(new_page_url, params={"cursor": new_cursor}, headers=claims())
    assert deleted.status_code == 404


def test_library_nested_folders_metadata_and_acl(client, database):
    def folder(name, parent_id=None, headers=None):
        return client.post(
            "/v1/folders", json={"name": name, "parent_id": parent_id}, headers=headers or claims()
        )

    def browse(folder_id=None, headers=None):
        return client.get(
            "/v1/library",
            params={"folder_id": folder_id} if folder_id else {},
            headers=headers or claims(),
        )

    parent = folder("业务资料").json()
    child = folder("合成制度", parent["id"]).json()
    assert folder(" 业务资料 ").status_code == 409
    assert folder("合成制度").status_code == 201
    assert folder("不可/用").status_code == 422
    outsider = claims(workspace="unrelated")
    reader = claims(principal="bob", role="reader")
    assert browse(child["id"], outsider).status_code == 404
    assert folder("越权目录", parent["id"], outsider).status_code == 404
    assert folder("只读目录", headers=reader).status_code == 403

    shared_text = b"Manual review authorizes example purchases."
    shared_id = upload(client, "policy.txt", shared_text, folder_id=child["id"]).json()["id"]
    private_id = upload(
        client,
        "private.txt",
        b"Internal verification steps.",
        visibility="private",
        folder_id=child["id"],
    ).json()["id"]
    assert upload(client, "duplicate.txt", shared_text).status_code == 409
    duplicate = upload(
        client, "duplicate.txt", shared_text, claims(principal="bob"), folder_id=child["id"]
    )
    assert duplicate.json()["duplicate"] and duplicate.json()["id"] == shared_id
    assert (
        upload(client, "out.txt", shared_text, outsider, folder_id=child["id"]).status_code == 404
    )
    listing = browse(child["id"], reader).json()
    assert listing["breadcrumbs"] == [parent, child]
    assert not listing["can_write"]
    assert listing["documents"] == [
        {
            "id": shared_id,
            "name": "policy.txt",
            "filename": "policy.txt",
            "folder_id": child["id"],
            "visibility": "workspace",
            "can_manage": False,
        }
    ]
    assert {item["id"] for item in browse(child["id"]).json()["documents"]} == {
        shared_id,
        private_id,
    }

    path = f"/v1/documents/{shared_id}"
    citation = ask(client, "Manual review?", reader)["citations"][0]
    assert citation["folder_path"] == ["业务资料", "合成制度"]
    assert client.get(citation["url"], headers=reader).json() == citation
    assert client.get(f"{path}/chunks", headers=reader).json() == [
        {key: value for key, value in citation.items() if key != "folder_path"}
    ]
    assert client.get(f"/v1/documents/{private_id}/chunks/0", headers=reader).status_code == 404
    assert client.get(citation["url"], headers=outsider).status_code == 404
    assert client.patch(path, json={"name": "只读"}, headers=reader).status_code == 403
    assert (
        client.patch(path, json={"name": "其他所有者"}, headers=claims(principal="bob")).status_code
        == 404
    )
    assert client.patch(path, json={"folder_id": "missing"}, headers=claims()).status_code == 404
    assert client.patch(path, json={"name": None}, headers=claims()).status_code == 422
    moved = client.patch(path, json={"name": "示例采购制度", "folder_id": None}, headers=claims())
    assert moved.json() == {
        "id": shared_id,
        "name": "示例采购制度",
        "filename": "policy.txt",
        "folder_id": None,
        "visibility": "workspace",
        "can_manage": True,
    }
    assert browse(child["id"], reader).json()["documents"] == []
    moved_citation = {**citation, "folder_path": []}
    assert client.get(citation["url"], headers=reader).json() == moved_citation
    assert client.get(citation["source_url"], headers=reader).content == shared_text

    with TestClient(create_app(database, TOKEN)) as restarted:
        assert restarted.get("/v1/library", headers=claims()).json()["documents"] == [moved.json()]
        assert ask(restarted, "Manual review?", reader)["citations"] == [moved_citation]


def test_replace_rolls_back_then_reindexes_and_invalidates_old_references(client, database):
    old_text = "先登记报销单。再在五个工作日内复核。".encode()
    new_text = "合成仓储规范要求扫码入库。".encode()
    folder = client.post("/v1/folders", json={"name": "验收"}, headers=claims()).json()
    old_id = upload(client, "original.txt", old_text, folder_id=folder["id"]).json()["id"]
    old_path = f"/v1/documents/{old_id}"
    old_ref = ask(client, "报销单")["citations"][0]

    def replace(headers=None, content=new_text):
        return client.put(
            old_path,
            params={"filename": "updated.txt"},
            content=content,
            headers=headers or claims(),
        )

    assert replace(claims(role="reader")).status_code == 403
    assert replace(claims(principal="bob")).status_code == 404
    assert replace(content=b"\xff").status_code == 422
    assert replace(content=old_text).json()["id"] == old_id
    conflict_id = upload(client, "conflict.txt", new_text).json()["id"]
    assert replace().status_code == 409
    assert client.delete(f"/v1/documents/{conflict_id}", headers=claims()).status_code == 204
    with psycopg.connect(database) as db:
        db.execute("""
            CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic delete failure'; END $$;
            CREATE TRIGGER block_replacement_cleanup BEFORE DELETE ON documents
            FOR EACH ROW EXECUTE FUNCTION fail_delete()
        """)
    assert replace().status_code == 503
    assert ask(client, "扫码入库")["refused"]
    assert ask(client, "报销单")["citations"] == [old_ref]
    assert client.get("/readyz").status_code == 200
    with psycopg.connect(database) as db:
        db.execute("DROP TRIGGER block_replacement_cleanup ON documents")

    result = replace()
    assert result.status_code == 200
    new_id = result.json()["id"]
    assert new_id != old_id
    assert replace().status_code == 404
    assert ask(client, "报销单")["refused"]
    new_ref = ask(client, "扫码入库", claims(principal="bob", role="reader"))["citations"][0]
    assert new_ref["document_id"] == new_id and new_ref["filename"] == "updated.txt"
    assert client.get(old_ref["url"], headers=claims()).status_code == 404
    assert client.get(old_ref["source_url"], headers=claims()).status_code == 404
    assert client.get(new_ref["source_url"], headers=claims()).content == new_text
    documents = client.get(
        "/v1/library", params={"folder_id": folder["id"]}, headers=claims()
    ).json()["documents"]
    assert documents == [
        {
            "id": new_id,
            "name": "original.txt",
            "filename": "updated.txt",
            "folder_id": folder["id"],
            "visibility": "workspace",
            "can_manage": True,
        }
    ]
    assert client.delete(f"/v1/documents/{new_id}", headers=claims()).status_code == 204
    assert ask(client, "扫码入库")["refused"]
    assert client.get(new_ref["url"], headers=claims()).status_code == 404
    assert client.get("/readyz").status_code == 200


def ask(client, question, headers=None):
    response = client.post("/v1/ask", json={"question": question}, headers=headers or claims())
    assert response.status_code == 200, response.text
    return response.json()


def docx(text, *, prefix=""):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
        output.writestr(
            "word/document.xml",
            prefix + '<w:document xmlns:w="http://schemas.openxmlformats.org/'
            f'wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t>'
            "</w:r></w:p></w:body></w:document>",
        )
    return archive.getvalue()


def pdf(*pages):
    writer = PdfWriter()
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    for text in pages:
        page = writer.add_blank_page(200, 200)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
        )
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 12 Tf 20 100 Td ({text}) Tj ET".encode("ascii"))
        page[NameObject("/Contents")] = stream
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def test_migration_is_repeatable_and_keeps_documents(client, database, database_options):
    document = upload(client, "manual.md", b"Travel approvals require manager signoff.")
    assert document.status_code == 200
    migrate(database_options)
    migrate(database_options)
    with psycopg.connect(database) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [("0010_workflow_storage",)]
        assert db.execute("SELECT COUNT(*) FROM documents").fetchone() == (1,)
    assert client.get("/healthz").json() == {"status": "ok"}


def test_server_requires_explicit_migration_and_token(database):
    with pytest.raises(ValueError):
        create_app(database, "")
    with psycopg.connect(database) as db:
        db.execute("UPDATE alembic_version SET version_num='0008_shared_trace'")
    with pytest.raises(RuntimeError, match="managed database migrations"):
        create_app(database, TOKEN)


def test_service_auth_and_role_checks_precede_body(client):
    spoof = {key: value for key, value in claims().items() if key != "Authorization"}
    assert upload(client, "test.md", b"X", spoof).status_code == 401
    assert client.post("/v1/ask", headers=spoof, content=b"{").status_code == 401
    assert client.post("/v1/ask", headers={"Authorization": f"Bearer {TOKEN}"}).status_code == 400
    headers = list(claims().items()) + [("X-KB-Workspace", "other")]
    assert client.post("/v1/ask", headers=headers).status_code == 400
    assert upload(client, "test.md", b"X", claims(role="reader")).status_code == 403


def test_permissions_and_reference_round_trip(client):
    response = upload(
        client, "审批.md", "报销审批时限为五个工作日。".encode(), visibility="private"
    )
    assert response.status_code == 200
    identifier = response.json()["id"]
    result = ask(client, "请问报销审批时限是多少？", claims(role="reader"))
    assert not result["refused"] and "五个工作日" in result["answer"]
    assert result["answer_mode"] == "extractive"
    ref = result["citations"][0]
    assert ref["document_id"] == identifier
    assert ref["line_start"] == ref["line_end"] == 1
    assert client.get(ref["url"], headers=claims()).json() == ref
    original = client.get(ref["source_url"], headers=claims())
    assert original.content.decode() == "报销审批时限为五个工作日。"
    assert original.headers["content-disposition"].startswith("attachment;")
    for denied in [claims(principal="bob"), claims(workspace="other")]:
        assert ask(client, "报销审批时限？", denied) == {
            "answer": "知识库中未找到依据",
            "refused": True,
            "citations": [],
            "answer_mode": "extractive",
        }
        for url in (ref["url"], ref["source_url"], f"/v1/documents/{identifier}/chunks"):
            assert client.get(url, headers=denied).status_code == 404
    assert ask(client, "报销审批时限和退款账户？")["refused"]


def test_ask_one_document_limits_sources_and_respects_visibility(client):
    """同主题资料仅使用指定版本，已删除、私有和跨工作区的目标均不能扩大范围。"""
    first = upload(client, "旧版.txt", "霜叶归档期限为三天。".encode()).json()["id"]
    second = upload(client, "新版.txt", "霜叶归档期限为七天。归档地点为北楼。".encode()).json()[
        "id"
    ]
    private = upload(
        client, "私有.txt", "霜叶归档期限为一天。".encode(), visibility="private"
    ).json()["id"]
    foreign = upload(client, "其他.txt", "霜叶归档期限为九天。".encode(), claims("other")).json()[
        "id"
    ]

    def scoped(document_id, question="霜叶归档期限？"):
        return client.post(
            "/v1/ask",
            json={"question": question, "document_id": document_id},
            headers=claims(principal="member", role="reader"),
        )

    for document_id, expected in [(first, "三天"), (second, "七天")]:
        response = scoped(document_id)
        assert response.status_code == 200
        answer = response.json()
        assert expected in answer["answer"]
        assert [item["document_id"] for item in answer["citations"]] == [document_id]
    refusal = scoped(first, "归档地点？").json()
    assert refusal == {
        "refused": True,
        "answer": "这份文档中未找到依据",
        "citations": [],
        "answer_mode": "extractive",
    }
    assert client.delete(f"/v1/documents/{first}", headers=claims()).status_code == 204
    for unavailable in [first, private, foreign, "0" * 32]:
        assert scoped(unavailable).json() == refusal
    assert scoped("").status_code == 422


def test_chunk_question_uses_only_selected_fragment_and_rejects_unavailable_targets(client):
    """同一文件的其他片段不能补充证据，替换后旧编号不能读取。"""
    source = "# 旧制\n霜叶归档期限为三天。归档地点为南楼。\n# 新制\n霜叶归档期限为七天。"
    target = upload(client, "policy.md", source.encode(), visibility="private").json()["id"]
    request = {"question": "霜叶归档期限？", "document_id": target, "chunk_ordinal": 2}
    response = client.post("/v1/ask", headers=claims(role="reader"), json=request)
    assert response.status_code == 200
    result = response.json()
    assert not result["refused"] and "七天" in result["answer"] and "三天" not in result["answer"]
    assert len(result["citations"]) == 1
    citation = result["citations"][0]
    assert citation["document_id"] == target and citation["ordinal"] == 2
    assert client.get(citation["url"], headers=claims()).json() == citation

    assert client.post(
        "/v1/ask", headers=claims(), json={**request, "question": "归档地点？"}
    ).json() == {
        "answer": "这段原文中未找到依据",
        "refused": True,
        "citations": [],
        "answer_mode": "extractive",
    }
    for headers in (claims(principal="other", role="reader"), claims(workspace="other")):
        assert client.post("/v1/ask", headers=headers, json=request).status_code == 404
    for ordinal in (3, 2**63):
        assert (
            client.post(
                "/v1/ask", headers=claims(), json={**request, "chunk_ordinal": ordinal}
            ).status_code
            == 404
        )
    replaced = client.put(
        f"/v1/documents/{target}?filename=policy.md",
        headers=claims(),
        content=source.replace("七天", "八天").encode(),
    )
    assert replaced.status_code == 200 and replaced.json()["id"] != target
    assert client.post("/v1/ask", headers=claims(), json=request).status_code == 404


@pytest.mark.parametrize(
    "scope",
    [
        {"chunk_ordinal": 1},
        {"document_id": None, "chunk_ordinal": 1},
        *(
            {"document_id": "0" * 32, "chunk_ordinal": value}
            for value in (None, "1", 1.0, True, 0, -1)
        ),
        {"document_id": "0" * 32, "chunk_ordinal": 1, "folder_id": None},
        {"document_id": "0" * 32, "chunk_ordinal": 1, "folder_id": "1" * 32},
    ],
)
def test_chunk_question_requires_strict_ordinal_and_document_without_folder(client, scope):
    response = client.post(
        "/v1/ask", headers=claims(), json={"question": "霜叶归档期限？", **scope}
    )
    assert response.status_code == 422


def test_folder_question_uses_direct_visible_documents(client):
    """父子与根目录分别检索；空分类、他人私有和其他工作区均不能扩大结果。"""

    def folder(name, parent=None):
        result = client.post(
            "/v1/folders", headers=claims(), json={"name": name, "parent_id": parent}
        )
        assert result.status_code == 201
        return result.json()["id"]

    parent = folder("采购")
    child = folder("附录", parent)
    empty = folder("空分类")
    reader = claims(principal="reader", role="reader")

    def policy(name, folder_id=None, visibility="workspace"):
        return upload(
            client,
            name + ".txt",
            f"归档期限按{name}办理。".encode(),
            folder_id=folder_id,
            visibility=visibility,
        ).json()["id"]

    root_doc = policy("通则")
    direct = {policy("合同", parent), policy("发票", parent)}
    child_doc = policy("细则", child)
    policy("私有", parent, "private")

    def query(headers=reader, **bounds):
        return client.post("/v1/ask", headers=headers, json={"question": "归档期限？", **bounds})

    def sources(**bounds):
        response = query(**bounds)
        assert response.status_code == 200
        return {item["document_id"] for item in response.json()["citations"]}

    assert sources(folder_id=parent) == direct
    assert sources(folder_id=child) == {child_doc}
    assert sources(folder_id=None) == {root_doc}
    assert sources() == direct | {root_doc, child_doc}
    refusal = query(folder_id=empty).json()
    assert refusal == {
        "refused": True,
        "answer": "当前分类中未找到依据",
        "citations": [],
        "answer_mode": "extractive",
    }
    assert query(folder_id="0" * 32).json() == refusal
    assert query(claims(workspace="other"), folder_id=parent).json() == refusal
    for invalid in [
        {"folder_id": ""},
        {"folder_id": parent, "document_id": child_doc},
        {"folder_id": None, "document_id": root_doc},
    ]:
        assert query(**invalid).status_code == 422
