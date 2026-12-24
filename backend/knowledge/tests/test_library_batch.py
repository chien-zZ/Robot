import pytest
from psycopg import sql

from myproject_kb.db import connect

from test_service import claims, upload


def folder(client, name, parent=None, headers=None):
    response = client.post("/v1/folders", json={"name": name, "parent_id": parent}, headers=headers or claims())
    assert response.status_code == 201, response.text
    return item("folder", response.json()["id"], parent)


def document(client, name, parent=None, headers=None, visibility="workspace", content=None):
    response = upload(client, name + ".txt", content or name.encode(), headers, visibility, parent)
    assert response.status_code == 200, response.text
    return item("document", response.json()["id"], parent)


def item(kind, identifier, parent=None):
    return {"kind": kind, "id": identifier, "parent_id": parent}


def batch(client, action, items, status=200, headers=None, **fields):
    response = client.post(f"/v1/library/batch/{action}", json={"items": items, **fields}, headers=headers or claims())
    assert response.status_code == status, response.text
    return response.json()


def library(client, folder_id=None, headers=None):
    response = client.get("/v1/library", params={"folder_id": folder_id} if folder_id else {}, headers=headers or claims())
    assert response.status_code == 200, response.text
    return response.json()


def test_mixed_move_keeps_identity_subtrees_and_citations(client, database):
    origin = folder(client, "Origin")["id"]
    target = folder(client, "Target")["id"]
    branch = folder(client, "Branch", origin)
    child = folder(client, "Child", branch["id"])
    nested = document(client, "Nested", child["id"], content=b"Original nested policy paragraph.")
    direct = document(client, "Direct", origin, visibility="private")
    endpoint = f"/v1/documents/{nested['id']}/chunks/1"
    before = client.get(endpoint, headers=claims()).json()

    selected = [nested, child, direct, branch]
    assert batch(client, "move", selected, target_folder_id=target) == {"moved_count": 2}
    after = client.get(endpoint, headers=claims()).json()
    assert after == {**before, "folder_path": ["Target", "Branch", "Child"]}
    assert library(client, target)["documents"] == [{
        "id": direct["id"], "folder_id": target, "filename": "Direct.txt",
        "name": "Direct.txt", "visibility": "private", "can_manage": True,
    }]
    with connect(database, readonly=True) as db:
        stored = db.execute("SELECT original, owner, acl_scope FROM documents WHERE id = %s", (direct["id"],)).fetchone()
    assert stored == {"original": b"Direct", "owner": "alice", "acl_scope": "alice"}
    batch(client, "move", selected, status=409, target_folder_id=None)
    in_target = [{**entry, "parent_id": target} for entry in (direct, branch)]
    assert batch(client, "move", in_target, target_folder_id=target) == {"moved_count": 0}
    assert batch(client, "move", in_target, target_folder_id=None) == {"moved_count": 2}
    assert {row["id"] for row in library(client)["folders"]} == {origin, target, branch["id"]}


def test_invalid_destinations_and_visible_name_conflicts_leave_all_sources_in_place(client):
    target = folder(client, "Target")["id"]
    branch = folder(client, "Branch")
    child = folder(client, "Child", branch["id"])["id"]
    direct = document(client, "Policy")
    items = [branch, direct]
    before = library(client)

    for invalid in (branch["id"], child):
        batch(client, "move", items, status=409, target_folder_id=invalid)
    foreign = folder(client, "Other", headers=claims(workspace="other"))["id"]
    batch(client, "move", items, status=404, target_folder_id=foreign)
    collision = folder(client, "Branch", target)
    batch(client, "move", items, status=409, target_folder_id=target)
    assert client.delete(f"/v1/folders/{collision['id']}", headers=claims()).status_code == 204
    bob = claims(principal="bob")
    visible = document(client, "Other", target, headers=bob, content=b"Different public policy")
    visible_url = f"/v1/documents/{visible['id']}"
    assert client.patch(visible_url, headers=bob, json={"name": "Policy.txt"}).status_code == 200
    batch(client, "move", items, status=409, target_folder_id=target)
    assert library(client) == before

    assert client.delete(visible_url, headers=bob).status_code == 204
    document(client, "Policy", target, headers=bob, visibility="private", content=b"Private policy")
    assert batch(client, "move", items, target_folder_id=target) == {"moved_count": 2}
    assert [row["id"] for row in library(client, target)["documents"]] == [direct["id"]]


def test_delete_requires_fresh_exact_preview_and_preserves_unselected_rows(client, database):
    branch = folder(client, "Branch")
    child = folder(client, "Child", branch["id"])
    nested = document(client, "Nested", child["id"])
    direct = document(client, "Direct")
    survivor = document(client, "Survivor")
    items = [branch, child, direct, nested]
    preview = batch(client, "delete-preview", items)
    assert (preview["folder_count"], preview["document_count"]) == (2, 2)
    assert preview["folders"] == [
        {"id": branch["id"], "name": "Branch", "parent_id": None, "folder_path": []},
        {"id": child["id"], "name": "Child", "parent_id": branch["id"], "folder_path": ["Branch"]},
    ]
    by_id = {row["id"]: row for row in preview["documents"]}
    assert by_id[nested["id"]]["folder_path"] == ["Branch", "Child"]
    assert by_id[direct["id"]]["folder_path"] == []

    new = document(client, "Added after preview", child["id"])
    batch(client, "delete", items, status=409, token=preview["token"])
    assert {row["id"] for row in library(client, child["id"])["documents"]} == {new["id"], nested["id"]}
    assert {row["id"] for row in library(client)["documents"]} == {direct["id"], survivor["id"]}
    fresh = batch(client, "delete-preview", items)
    assert fresh["token"] != preview["token"]
    assert batch(client, "delete", list(reversed(items)), token=fresh["token"]) == {"folder_count": 2, "document_count": 3}
    batch(client, "delete", items, status=409, token=fresh["token"])
    assert [row["id"] for row in library(client)["documents"]] == [survivor["id"]]
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT COUNT(*) FROM chunks").fetchone()["count"] == 1
        assert db.execute("SELECT COUNT(*) FROM chunk_vectors").fetchone()["count"] == 1


def test_writer_and_acl_checks_cover_explicit_and_nested_items(client):
    branch = folder(client, "Branch")
    nested = folder(client, "Child", branch["id"])["id"]
    direct = document(client, "Direct")
    items = [branch, direct]
    preview = batch(client, "delete-preview", items)
    blocked = document(client, "Private nested", nested, headers=claims(principal="bob"), visibility="private")
    requests = {"delete-preview": {}, "move": {"target_folder_id": None}, "delete": {"token": preview["token"]}}
    for action, fields in requests.items():
        batch(client, action, items, status=403, headers=claims(role="reader"), **fields)
        result = batch(client, action, items, status=403, **fields)
        assert result == {"detail": "Library selection contains documents you cannot manage"}
        batch(client, action, items, status=409, headers=claims(workspace="other"), **fields)
        batch(client, action, [blocked, direct], status=409, **fields)
    assert library(client)["documents"][0]["id"] == direct["id"]
    assert library(client, nested, claims(principal="bob"))["documents"][0]["id"] == blocked["id"]
    assert client.post("/v1/library/batch/delete-preview", json={"items": items}).status_code == 401


def test_database_failure_rolls_back_mixed_move_and_delete(client, database):
    branch = folder(client, "Branch")
    target = folder(client, "Target")["id"]
    direct = document(client, "Direct")
    items = [branch, direct]
    before = library(client)
    with connect(database) as db:
        db.execute(sql.SQL("ALTER TABLE documents ADD CHECK (folder_id IS DISTINCT FROM {})").format(sql.Literal(target)))
        db.execute("CREATE TABLE test_folder_reference (folder_id text REFERENCES folders(id))")
        db.execute("INSERT INTO test_folder_reference VALUES (%s)", (branch["id"],))

    batch(client, "move", items, status=503, target_folder_id=target)
    assert library(client) == before
    assert library(client, target)["folders"] == []
    preview = batch(client, "delete-preview", items)
    batch(client, "delete", items, status=503, token=preview["token"])
    assert library(client) == before
    assert batch(client, "delete-preview", items) == preview
    with connect(database, readonly=True) as db:
        assert db.execute("SELECT COUNT(*) FROM trace_cleanup").fetchone()["count"] == 0
        assert db.execute("SELECT COUNT(*) FROM chunks").fetchone()["count"] == 1


@pytest.mark.parametrize("action, payload", [
    ("move", {"items": []}),
    ("move", {"items": [item("folder", "1" * 32)]}),
    ("delete-preview", {"items": [item("document", "1" * 32)] * 2}),
    ("delete-preview", {"items": [{"kind": "folder", "id": "1" * 32}]}),
    ("delete", {"items": [item("document", "1" * 32)], "token": "invalid"}),
])
def test_invalid_batch_requests(client, action, payload):
    response = client.post(f"/v1/library/batch/{action}", headers=claims(), json=payload)
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid library selection request"}
