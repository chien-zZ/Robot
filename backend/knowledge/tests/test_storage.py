import struct

import psycopg
from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import TOKEN
from disposable_postgres import isolated_database, migrate, uri
from fastapi.testclient import TestClient

from myproject_kb.api import create_app
from myproject_kb.db import connect
from myproject_kb.search import dense_candidates, document_scope
from myproject_kb.parsing import (
    MARKDOWN_MAX_BYTES,
    MARKDOWN_MAX_CHUNKS,
    MARKDOWN_MAX_LINES,
    MARKDOWN_MAX_TEXT,
    MAX_BYTES,
    MAX_CHUNKS,
    MAX_PAGES,
    MAX_TEXT,
)

from test_service import ask, claims, docx, pdf, upload


def test_migration_is_repeatable_and_keeps_documents(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0023_temporary_access")
        database = uri(options)
        with TestClient(create_app(database, TOKEN)) as client:
            assert client.get("/readyz").json() == {"status": "ok"}
            document = upload(client, "manual.md", b"Travel approvals require manager signoff.")
            assert document.status_code == 200
            old_id = document.json()["id"]
            replaced = client.put(f"/v1/documents/{old_id}?filename=manual.md", headers=claims(), content=b"New travel procedure.")
            assert replaced.status_code == 200 and replaced.json()["id"] != old_id
            migrate(options)
            migrate(options)
            with psycopg.connect(database) as db:
                assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [("0029_account_session_revocation",)]
                assert db.execute("SELECT COUNT(*) FROM travel_review_events").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM documents").fetchone() == (1,)
                assert db.execute("SELECT count(*) FROM knowledge_replacements").fetchone() == (0,)
            assert client.get("/readyz").json() == {"status": "ok"}


def test_replacement_lineage_tracks_latest_then_expires_on_delete(client, database):
    original = upload(client, "guide.txt", b"Original guide.").json()["id"]

    def replace(source, text):
        response = client.put(f"/v1/documents/{source}?filename=guide.txt", headers=claims(), content=text)
        assert response.status_code == 200
        return response.json()["id"]

    second = replace(original, b"Second guide.")
    assert replace(second, b"Second guide.") == second
    latest = replace(second, b"Latest guide.")
    with psycopg.connect(database, autocommit=True) as db:
        assert dict(db.execute("SELECT previous_id,current_id FROM knowledge_replacements")) == {original: latest, second: latest}
        assert client.delete(f"/v1/documents/{latest}", headers=claims()).status_code == 204
        assert upload(client, "guide.txt", b"Original guide.").json()["id"] != original
        assert db.execute("SELECT count(*) FROM knowledge_replacements").fetchone() == (0,)


def test_deduplication_preserves_acl_and_is_concurrent(client):
    data = b"Retention period is three years."
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(lambda i: upload(client, f"retention-{i}.txt", data).json(), range(4))
        )
    assert sum(not row["duplicate"] for row in results) == 1
    assert len({row["id"] for row in results}) == 1
    groups = [
        upload(client, "retention.md", data, claims(principal="bob"), "workspace").json(),
        upload(client, "retention.md", data, claims(), "private").json(),
        upload(client, "retention.md", data, claims(principal="bob"), "private").json(),
        upload(client, "retention.md", data, claims(workspace="other"), "workspace").json(),
    ]
    assert groups[0]["duplicate"] and groups[0]["id"] == results[0]["id"]
    assert len({row["id"] for row in groups}) == 4
    assert not ask(client, "Retention period?", claims(principal="carol", role="reader"))["refused"]


def test_parser_bounds_and_retry(client):
    attempts = [
        ("broken.docx", b"invalid ZIP", 422),
        ("dtd.docx", docx("unsafe", prefix="<!DOCTYPE document>"), 422),
        ("large-part.docx", docx("A" * MAX_BYTES), 422),
        ("broken.pdf", b"invalid PDF", 422),
        ("page-limit.pdf", pdf(*(["page"] * (MAX_PAGES + 1))), 422),
        ("binary.txt", b"string\x00data", 422),
        ("large.txt", b"x" * (MAX_TEXT + 1), 422),
        ("stream.txt", b"x" * (MAX_BYTES + 1), 413),
        ("unknown.html", b"test", 415),
    ]
    for name, data, status in attempts:
        assert upload(client, name, data).status_code == status, name
    assert (
        upload(client, "broken.docx", docx("Invoice approval requires review")).status_code == 200
    )
    assert not ask(client, "Invoice approval?")["refused"]
    assert client.post("/v1/ask", headers=claims(), content=b"x" * 8193).status_code == 413


def test_full_markdown_book_can_be_uploaded_replaced_and_cited(client):
    """书超出旧字节、字符、行数和片段限制，最后一章仍可问答和下载。"""
    prefix = "# 前言\n".encode() + ("甲乙丙丁" * 16 + "\n").encode() * 12_000
    content = prefix + "## 结尾\n原版密语。\n".encode()
    assert len(content) > MAX_BYTES
    response = upload(client, "book.MD", content)
    assert response.status_code == 200
    document = response.json()
    assert document["chunk_count"] > MAX_CHUNKS
    old_citation = ask(client, "原版密语")["citations"][0]
    assert (old_citation["ordinal"], old_citation["line_start"], old_citation["line_end"]) == (
        document["chunk_count"],
        12_002,
        12_003,
    )
    assert client.get(old_citation["source_url"], headers=claims()).content == content
    assert old_citation["section_path"] == ["前言", "结尾"]
    assert client.get(old_citation["url"], headers=claims()).json()["section_path"] == [
        "前言",
        "结尾",
    ]
    continuation = client.get(f"/v1/documents/{document['id']}/chunks/2", headers=claims()).json()
    assert continuation["section_path"] == ["前言"]
    assert "# 前言" not in continuation["text"]

    revised = prefix + "## 结尾\n修订口令。\n".encode()
    result = client.put(
        f"/v1/documents/{document['id']}",
        params={"filename": "book-v2.md"},
        headers=claims(),
        content=revised,
    )
    assert result.status_code == 200
    assert ask(client, "原版密语")["refused"]
    new_citation = ask(client, "修订口令")["citations"][0]
    assert new_citation["document_id"] == result.json()["id"]
    assert new_citation["line_end"] == 12_003
    assert client.get(new_citation["source_url"], headers=claims()).content == revised


@pytest.mark.parametrize(
    ("invalid", "status", "detail"),
    [
        (b"x" * (MARKDOWN_MAX_BYTES + 1), 413, "Request body too large"),
        (b"\xff", 422, "Invalid Markdown UTF-8"),
        (b"binary\x01", 422, "Invalid Markdown text"),
        (b"\xef\xbb\xbf \t\n", 422, "Document contains no indexable text"),
        (b"", 422, "Document contains no indexable text"),
        (b"x" * (MARKDOWN_MAX_TEXT + 1), 422, "Markdown text is too long"),
        (b"chapter\n" * (MARKDOWN_MAX_LINES + 1), 422, "Too many Markdown source lines"),
        (b"# New chapter\n" * (MARKDOWN_MAX_CHUNKS + 1), 422, "Too many Markdown indexed chunks"),
    ],
    ids=["bytes", "utf8", "control", "whitespace", "empty", "characters", "lines", "chunks"],
)
def test_invalid_markdown_upload_and_replace_preserve_existing_document(
    client, invalid, status, detail
):
    """服务入口给出一致且固定的错误，失败的写入不改变原文件和索引。"""
    content = b"# Policy\nRetain signed receipts."
    original = upload(client, "policy.md", content).json()
    path = f"/v1/documents/{original['id']}"
    rejected_upload = upload(client, "invalid.md", invalid)
    rejected_replace = client.put(
        path, params={"filename": "invalid.md"}, headers=claims(), content=invalid
    )
    for response in (rejected_upload, rejected_replace):
        assert response.status_code == status
        assert response.json() == {"detail": detail}
    assert client.get(path + "/source", headers=claims()).content == content
    assert ask(client, "signed receipts")["citations"][0]["document_id"] == original["id"]
    assert [
        row["id"] for row in client.get("/v1/library", headers=claims()).json()["documents"]
    ] == [original["id"]]


def test_duplicate_content_cannot_bypass_requested_format_limits(client):
    """已有 Markdown 的同一正文改用 TXT 扩展名时，仍要执行 TXT 的限制。"""
    content = (b"synthetic terms\n" * 9_000) + b"z" * MAX_TEXT
    original = upload(client, "book.md", content).json()
    assert upload(client, "book.txt", content).status_code == 422
    response = client.put(
        f"/v1/documents/{original['id']}",
        params={"filename": "book.txt"},
        headers=claims(),
        content=content,
    )
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid or oversized extracted text"}


def test_fifty_synthetic_documents_index_and_pdf_cites_page(client):
    for i in range(50):
        text = f"Synthetic specimen record{i:02} is active"
        name, data = [
            (f"{i}.md", text.encode()),
            (f"{i}.docx", docx(text)),
            (f"{i}.pdf", pdf("Synthetic cover page", text)),
        ][i % 3]
        response = upload(client, name, data)
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["status"] == "indexed" and not result["duplicate"]
        ref = ask(client, f"record{i:02}?")["citations"][0]
        assert ref["document_id"] == result["id"]
        assert client.get(ref["url"], headers=claims()).json() == ref
        if name.endswith(".pdf"):
            assert ref["page"] == 2
            assert ref["source_url"].endswith("#page=2")
            assert client.get(ref["source_url"], headers=claims()).content == data


def test_readiness_rechecks_revision_and_index(client, database):
    assert client.get("/readyz").json() == {"status": "ok"}
    response = upload(client, "manual.md", b"Equipment approval is required.")
    assert response.status_code == 200
    with psycopg.connect(database) as db:
        for sql, recovery in (
            (
                "UPDATE alembic_version SET version_num = '0008_shared_trace'",
                "UPDATE alembic_version SET version_num = '0010_workflow_storage'",
            ),
            ("DROP INDEX chunk_terms", "CREATE INDEX chunk_terms ON chunks USING gin(terms)"),
        ):
            db.execute(sql)
            db.commit()
            ready = client.get("/readyz")
            assert ready.status_code == 503
            assert ready.json() == {"detail": "Knowledge base unavailable"}
            assert client.get("/healthz").json() == {"status": "ok"}
            db.execute(recovery)
            db.commit()
            assert client.get("/readyz").json() == {"status": "ok"}


def test_dense_search_filters_acl_signature_and_dimensions_in_sql(client, database):
    cases = [
        ("second", "workspace", "alice", "office", "match", 2, "[0.8,0.6]"),
        ("best", "workspace", "alice", "office", "match", 2, "[1,0]"),
        ("secret", "private", "bob", "office", "match", 2, "[1,0]"),
        ("external", "workspace", "alice", "other", "match", 2, "[1,0]"),
        ("other-model", "workspace", "alice", "office", "other", 2, "[1,0]"),
        ("other-dimensions", "workspace", "alice", "office", "match", 3, "[1,0,0]"),
    ]
    with connect(database) as db:
        for name, visibility, owner, workspace, signature, size, vector in cases:
            result = upload(client, name + ".txt", f"Evidence {name}".encode(),
                            claims(workspace=workspace, principal=owner), visibility)
            assert result.status_code == 200, result.text
            db.execute("""INSERT INTO chunk_embeddings SELECT id,%s,%s,%s::vector
                FROM chunks WHERE document_id=%s""", (signature, size, vector, result.json()["id"]))
        visible, params = document_scope(("office", "alice"), None, None)
        rows = dense_candidates(db, visible, params, "match", struct.pack("<2f", 1, 0))
        assert [row["filename"] for row in rows] == ["best.txt", "second.txt"]


def test_delete_owner_only_and_recovers_from_database_failure(client, database):
    original = b"Overtime approval requires review."
    uploaded = upload(client, "overtime.md", original).json()
    url = f"/v1/documents/{uploaded['id']}"
    assert client.delete(url).status_code == 401
    assert client.delete(url, headers=claims(role="reader")).status_code == 403
    assert client.delete(url, headers=claims(principal="bob")).status_code == 404
    assert client.delete(url, headers=claims(workspace="elsewhere")).status_code == 404

    with psycopg.connect(database) as db:
        db.execute("""
            CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic storage failure'; END $$;
            CREATE TRIGGER block_delete BEFORE DELETE ON documents FOR EACH ROW EXECUTE FUNCTION fail_delete()
        """)
    failure = client.delete(url, headers=claims())
    assert failure.status_code == 503
    assert failure.json() == {"detail": "Knowledge base unavailable"}
    assert client.get(url + "/source", headers=claims()).content == original
    assert not ask(client, "Overtime approval?")["refused"]
    assert not ask(client, "Overtime authorization?")["refused"]
    assert upload(client, "overtime.md", original).json()["duplicate"]
    assert client.get("/readyz").status_code == 200

    with psycopg.connect(database) as db:
        db.execute("DROP TRIGGER block_delete ON documents")
    assert client.delete(url, headers=claims()).status_code == 204
    assert client.delete(url, headers=claims()).status_code == 404
    assert client.get(url + "/source", headers=claims()).status_code == 404
    assert client.get(url + "/chunks", headers=claims()).status_code == 404
    assert ask(client, "Overtime approval?")["refused"]
    assert ask(client, "Overtime authorization?")["refused"]
    with psycopg.connect(database) as db:
        for table in ("documents", "chunks", "chunk_vectors", "chunk_embeddings"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    reuploaded = upload(client, "overtime.md", original).json()
    assert not reuploaded["duplicate"] and reuploaded["id"] != uploaded["id"]


def test_upload_rolls_back_after_vector_write_failure_and_retries(client, database):
    original = b"Overtime approval requires review."
    with psycopg.connect(database) as db:
        db.execute("""
            ALTER TABLE chunk_vectors ADD CONSTRAINT block_vector CHECK (false) NOT VALID
        """)
    assert upload(client, "overtime.md", original).status_code == 503
    with psycopg.connect(database) as db:
        for table in ("documents", "chunks", "chunk_vectors", "chunk_embeddings"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
        db.execute("ALTER TABLE chunk_vectors DROP CONSTRAINT block_vector")
    assert upload(client, "overtime.md", original).json()["duplicate"] is False
    assert not ask(client, "Overtime authorization?")["refused"]
