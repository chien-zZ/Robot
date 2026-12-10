"""利用合成模型响应验证入库、模型隔离、历史补建和 ACL。"""

import io
import json
import struct

import pytest
from fastapi.testclient import TestClient

from myproject_kb import embedding_backfill
from myproject_kb.api import Caller, create_app, ingest, remove_document, replace_document
from myproject_kb.db import connect, require_current, write_transaction
from myproject_kb.embedding import EmbeddingClient, EmbeddingUnavailable, parse_vectors
from myproject_kb.embedding_backfill import backfill_embeddings
from myproject_kb.search import ChunkNotFound, retrieve

OWNER = Caller("one", "owner", "writer")
READER = ("one", "guest")
MODEL = EmbeddingClient("http://fake.invalid/v1", "synthetic-v1", "fake-key")
NEXT_MODEL = EmbeddingClient("http://fake.invalid/v1", "synthetic-v2", "")


def fake_provider(monkeypatch, respond):
    requests = []

    class Opener:
        def open(self, request, timeout):
            payload = json.loads(request.data)
            requests.append((request, payload, timeout))
            # 用逆序响应检查按 index 对齐，形状沿用模型服务协议。
            records = [
                {"index": index, "embedding": respond(text, payload["model"])}
                for index, text in enumerate(payload["input"])
            ]
            return io.BytesIO(json.dumps({"data": records[::-1]}).encode())

    monkeypatch.setattr("myproject_kb.embedding.build_opener", lambda *_: Opener())
    return requests


def test_semantic_acl_and_model_switch(database, monkeypatch):
    requests = fake_provider(
        monkeypatch,
        lambda text, model: [0, 1] if text == "配餐清单" or model == NEXT_MODEL.model else [1, 0],
    )
    private = ingest(database, OWNER, "secret.txt", "private", b"Visa procedure", embedding=MODEL)
    public = ingest(database, OWNER, "public.txt", "workspace", b"Travel permit", embedding=MODEL)
    assert [payload["input"] for _, payload, _ in requests] == [
        ["Visa procedure"],
        ["Travel permit"],
    ]
    assert requests[0][0].full_url == "http://fake.invalid/v1/embeddings"
    assert requests[0][0].get_header("Authorization") == "Bearer fake-key"
    assert not retrieve(database, ("other", "reader"), "怎样出境", MODEL)
    assert len(requests) == 2
    assert [row["document_id"] for row in retrieve(database, READER, "怎样出境", MODEL)] == [
        public["id"]
    ]
    rows = retrieve(database, OWNER.acl, "怎样出境", MODEL)
    assert {row["document_id"] for row in rows} == {private["id"], public["id"]}
    assert all("vector" not in dict(row) for row in rows)
    assert not retrieve(database, READER, "配餐清单", MODEL)
    assert not retrieve(database, READER, "怎样出境", NEXT_MODEL)

    duplicate = ingest(
        database, OWNER, "public.txt", "workspace", b"Travel permit", embedding=NEXT_MODEL
    )
    assert duplicate["duplicate"] and duplicate["id"] == public["id"]
    assert [row["document_id"] for row in retrieve(database, READER, "怎样出境", NEXT_MODEL)] == [
        public["id"]
    ]
    assert requests[-1][0].get_header("Authorization") is None
    assert requests[-2][1]["input"] == ["Travel permit"]
    assert len(retrieve(database, READER, "怎样出境", MODEL)) == 1


def test_scoped_semantic_search_limits_candidates_before_ranking(database, monkeypatch):
    """六个相同分数的干扰项不能挤掉目标；私有或未建向量的目标不能触发模型。"""
    requests = fake_provider(monkeypatch, lambda *_: [1, 0])
    for index in range(6):
        ingest(database, OWNER, f"{index}.txt", "workspace", str(index).encode(), embedding=MODEL)
    target = ingest(database, OWNER, "target.txt", "workspace", b"Travel permit", embedding=MODEL)
    private = ingest(database, OWNER, "private.txt", "private", b"Visa", embedding=MODEL)
    legacy = ingest(database, OWNER, "legacy.txt", "workspace", b"Old guide")
    rows = retrieve(database, READER, "怎样出境", MODEL, target["id"])
    assert [row["document_id"] for row in rows] == [target["id"]]
    requests.clear()
    for document_id in [private["id"], legacy["id"], "0" * 32]:
        assert not retrieve(database, READER, "怎样出境", MODEL, document_id)
    assert not requests


def test_chunk_embedding_filters_before_ranking_and_model_call(database, monkeypatch):
    """即使同文档前六片向量同分，选定的第七片也能进入候选。"""
    requests = fake_provider(monkeypatch, lambda *_: [1, 0])
    content = "\n".join(f"# Section {index}\nTravel permit" for index in range(1, 8))
    target = ingest(database, OWNER, "guide.md", "private", content.encode(), embedding=MODEL)
    requests.clear()
    rows = retrieve(database, OWNER.acl, "怎样出境", MODEL, target["id"], chunk_ordinal=7)
    assert [(row["document_id"], row["ordinal"]) for row in rows] == [(target["id"], 7)]
    assert [payload["input"] for _, payload, _ in requests] == [["怎样出境"]]
    requests.clear()
    with pytest.raises(ChunkNotFound):
        retrieve(database, READER, "怎样出境", MODEL, target["id"], chunk_ordinal=7)
    with pytest.raises(ChunkNotFound):
        retrieve(database, OWNER.acl, "怎样出境", MODEL, target["id"], chunk_ordinal=8)
    assert not retrieve(database, OWNER.acl, "怎样出境", NEXT_MODEL, target["id"], chunk_ordinal=7)
    assert not requests


def test_folder_embedding_filters_before_ranking_and_model_call(client, database, monkeypatch):
    """同分的目录外向量不能挤掉目标；没有可读向量的目录不发送问题。"""
    from test_service import claims

    writer = claims(workspace=OWNER.workspace, principal=OWNER.principal)
    folder = client.post("/v1/folders", headers=writer, json={"name": "出行"}).json()["id"]
    requests = fake_provider(monkeypatch, lambda *_: [1, 0])
    for index in range(6):
        ingest(database, OWNER, f"{index}.txt", "workspace", str(index).encode(), embedding=MODEL)
    target = ingest(database, OWNER, "guide.txt", "workspace", b"Travel permit", folder, MODEL)
    ingest(database, OWNER, "secret.txt", "private", b"Internal guide", folder, MODEL)
    rows = retrieve(database, READER, "怎样出境", MODEL, folder_id=folder)
    assert [row["document_id"] for row in rows] == [target["id"]]
    requests.clear()
    assert not retrieve(database, READER, "怎样出境", MODEL, folder_id="0" * 32)
    assert not requests


def test_failed_indexing_and_replacement_leave_prior_document(database, monkeypatch):
    responses = {"Travel permit": [1, 0], "New travel procedure": [0, 0], "Unknown": [0, 0]}
    fake_provider(monkeypatch, lambda text, _: responses[text])
    previous = ingest(database, OWNER, "old.txt", "workspace", b"Travel permit", embedding=MODEL)
    with pytest.raises(EmbeddingUnavailable):
        replace_document(database, OWNER, previous["id"], "new.txt", b"New travel procedure", MODEL)
    with pytest.raises(EmbeddingUnavailable):
        ingest(database, OWNER, "new.txt", "workspace", b"New travel procedure", embedding=MODEL)
    with pytest.raises(EmbeddingUnavailable):
        retrieve(database, OWNER.acl, "Unknown", MODEL)

    with connect(database, readonly=True) as db:
        assert [(row["id"], row["original"]) for row in db.execute("SELECT id, original FROM documents")] == [
            (previous["id"], b"Travel permit")
        ]
        assert db.execute("SELECT count(*) AS n FROM chunk_embeddings").fetchone()["n"] == 1

    responses["New travel procedure"] = [1, 0]
    updated = replace_document(
        database, OWNER, previous["id"], "new.txt", b"New travel procedure", MODEL
    )
    assert updated["id"] != previous["id"]
    with write_transaction(database) as db:
        remove_document(db, updated["id"])
        assert not db.execute("SELECT 1 FROM chunk_embeddings").fetchone()
    require_current(database)


def test_service_failure_keeps_legacy_source_available(database, monkeypatch):
    monkeypatch.setenv("MYPROJECT_KB_EMBEDDING_BASE_URL", MODEL.base_url)
    monkeypatch.setenv("MYPROJECT_KB_EMBEDDING_MODEL", MODEL.model)
    fake_provider(monkeypatch, lambda text, _: [0, 0] if text == "新流程" else [1, 0])
    token = "synthetic-service-token-only"
    headers = {
        "Authorization": f"Bearer {token}",
        "X-KB-Workspace": OWNER.workspace,
        "X-KB-Principal": OWNER.principal,
        "X-KB-Role": OWNER.role,
    }
    with TestClient(create_app(database, token)) as client:
        uploaded = client.post(
            "/v1/documents?filename=old.txt", headers=headers, content=b"Travel permit"
        )
        assert uploaded.status_code == 200
        document = "/v1/documents/" + uploaded.json()["id"]
        failure = client.put(f"{document}?filename=new.txt", headers=headers, content="新流程")
        assert failure.status_code == 503
        assert failure.json() == {"detail": "Embedding service unavailable"}
        assert client.get(f"{document}/source", headers=headers).content == b"Travel permit"
        assert client.get("/readyz").status_code == 200


def test_backfill_restarts_without_attaching_vectors_to_replaced_chunks(database, monkeypatch):
    first = ingest(database, OWNER, "one.txt", "private", b"First synthetic note")
    second = ingest(database, OWNER, "two.txt", "private", b"Second synthetic note")
    monkeypatch.setattr(embedding_backfill, "BATCH_SIZE", 1)
    requests = fake_provider(
        monkeypatch,
        lambda text, _: [1, 0] if text == "First synthetic note" else [0, 0],
    )
    with pytest.raises(EmbeddingUnavailable):
        backfill_embeddings(database, MODEL)
    require_current(database)

    def replace_before_backfill_commit(text, _):
        assert text == "Second synthetic note"
        # 回填期间替换文档时，旧向量只能对应原片段。
        with write_transaction(database) as db:
            remove_document(db, second["id"])
        ingest(database, OWNER, "three.txt", "private", b"Third synthetic note")
        return [1, 0]

    fake_provider(monkeypatch, replace_before_backfill_commit)
    assert backfill_embeddings(database, MODEL) == 0
    with connect(database, readonly=True) as db:
        assert (
            db.execute("""
            SELECT c.document_id FROM chunk_embeddings e JOIN chunks c ON c.id = e.chunk_id
        """).fetchone()["document_id"]
            == first["id"]
        )
    assert [payload["input"] for _, payload, _ in requests] == [
        ["First synthetic note"],
        ["Second synthetic note"],
    ]
    fake_provider(monkeypatch, lambda text, _: [1, 0])
    assert backfill_embeddings(database, MODEL) == 1
    assert backfill_embeddings(database, MODEL) == 0


@pytest.mark.parametrize("vector", [[True], [float("nan")], [float("inf")], [0, 0], ["1"], []])
def test_invalid_embedding_response(vector):
    with pytest.raises(ValueError):
        parse_vectors(json.dumps({"data": [{"index": 0, "embedding": vector}]}).encode(), 1)


def test_embedding_response_order_and_dimension():
    rows = [{"index": 1, "embedding": [0, 2]}, {"index": 0, "embedding": [2, 0]}]
    packed = parse_vectors(json.dumps({"data": rows}).encode(), 2)
    assert [struct.unpack("<2f", vector) for vector in packed] == [(1, 0), (0, 1)]
    rows[1]["embedding"] = [1]
    with pytest.raises(ValueError):
        parse_vectors(json.dumps({"data": rows}).encode(), 2)
