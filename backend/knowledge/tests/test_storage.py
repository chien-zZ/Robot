import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from conftest import TOKEN
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.engine import URL

from myproject_kb.api import create_app
from myproject_kb.db import REVISION, migrate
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
    with sqlite3.connect(database) as db:
        for sql, recovery in (
            (
                "UPDATE alembic_version SET version_num = 'kb_0001'",
                f"UPDATE alembic_version SET version_num = '{REVISION}'",
            ),
            (
                "DELETE FROM chunk_vectors",
                """INSERT INTO chunk_vectors SELECT id, '["approval","equipment","required"]'
                   FROM chunks""",
            ),
            (
                "DROP TABLE chunk_index",
                "CREATE VIRTUAL TABLE chunk_index USING fts5(terms)",
            ),
        ):
            db.execute(sql)
            db.commit()
            ready = client.get("/readyz")
            assert ready.status_code == 503
            assert ready.json() == {"detail": "Knowledge base unavailable"}
            assert client.get("/healthz").json() == {"status": "ok"}
            db.execute(recovery)
            if sql.startswith("DROP"):
                db.execute(
                    "INSERT INTO chunk_index (rowid, terms) "
                    "SELECT id, 'equipment approval required' FROM chunks"
                )
            db.commit()
            assert client.get("/readyz").json() == {"status": "ok"}


@pytest.mark.parametrize("revision", ["kb_0001", "kb_0002", "kb_0003"])
def test_legacy_migration_backfills_and_preserves_original(tmp_path, revision):
    path = tmp_path / "legacy.sqlite"
    config = Config()
    config.set_main_option(
        "script_location",
        str(Path(__file__).resolve().parents[1] / "src/myproject_kb/migrations"),
    )
    engine = create_engine(URL.create("sqlite", database=str(path)))
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            config.attributes["connection"] = connection
            command.upgrade(config, "kb_0001")
    finally:
        engine.dispose()

    original = b"Overtime approval requires review."
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ("old", "office", "alice", "private", "alice", "legacy.md", "digest", original),
        )
        db.execute("INSERT INTO chunks VALUES (7, 'old', 1, NULL, 1, 1, ?)", (original.decode(),))
        db.execute(
            "INSERT INTO chunk_index (rowid, terms) VALUES (7, 'overtime approval requires review')"
        )
    if revision != "kb_0001":
        engine = create_engine(URL.create("sqlite", database=str(path)))
        try:
            with engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                config.attributes["connection"] = connection
                command.upgrade(config, revision)
        finally:
            engine.dispose()
    folder_id = "archived" if revision == "kb_0003" else None
    if folder_id is not None:
        with sqlite3.connect(path) as db:
            db.execute("INSERT INTO folders VALUES (?, 'office', NULL, 'Archive')", (folder_id,))
            db.execute(
                "UPDATE documents SET folder_id = ?, display_name = 'Archive copy'", (folder_id,)
            )
    migrate(path)
    migrate(path)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT count(*) FROM chunk_embeddings").fetchone()[0] == 0
    with TestClient(create_app(path, TOKEN)) as client:
        assert client.get("/readyz").status_code == 200
        ref = ask(client, "Overtime authorization?")["citations"][0]
        assert ref["document_id"] == "old"
        assert client.get(ref["source_url"], headers=claims()).content == original
        assert ask(client, "Overtime authorization?", claims(principal="bob"))["refused"]
        location = f"/v1/library?folder_id={folder_id}" if folder_id is not None else "/v1/library"
        root = client.get(location, headers=claims()).json()
        assert root["documents"][0]["id"] == "old"
        assert root["documents"][0]["name"] == ("Archive copy" if folder_id else "legacy.md")
        assert root["documents"][0]["visibility"] == "private"
        assert root["documents"][0]["folder_id"] == folder_id
        assert not client.get(location, headers=claims(principal="bob")).json()["documents"]


def test_migration_refuses_foreign_database(tmp_path):
    path = tmp_path / "foreign.sqlite"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE unrelated (value TEXT)")
        db.execute("INSERT INTO unrelated VALUES ('keep')")
    original = path.read_bytes()
    with pytest.raises(RuntimeError, match="dedicated"):
        migrate(path)
    assert path.read_bytes() == original


def test_delete_owner_only_and_recovers_from_database_failure(client, database):
    original = b"Overtime approval requires review."
    uploaded = upload(client, "overtime.md", original).json()
    url = f"/v1/documents/{uploaded['id']}"
    assert client.delete(url).status_code == 401
    assert client.delete(url, headers=claims(role="reader")).status_code == 403
    assert client.delete(url, headers=claims(principal="bob")).status_code == 404
    assert client.delete(url, headers=claims(workspace="elsewhere")).status_code == 404

    with sqlite3.connect(database) as db:
        db.execute("""
            CREATE TRIGGER block_delete BEFORE DELETE ON documents
            BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END
        """)
    failure = client.delete(url, headers=claims())
    assert failure.status_code == 503
    assert failure.json() == {"detail": "Knowledge base unavailable"}
    assert client.get(url + "/source", headers=claims()).content == original
    assert not ask(client, "Overtime approval?")["refused"]
    assert not ask(client, "Overtime authorization?")["refused"]
    assert upload(client, "overtime.md", original).json()["duplicate"]
    assert client.get("/readyz").status_code == 200

    with sqlite3.connect(database) as db:
        db.execute("DROP TRIGGER block_delete")
    assert client.delete(url, headers=claims()).status_code == 204
    assert client.delete(url, headers=claims()).status_code == 404
    assert client.get(url + "/source", headers=claims()).status_code == 404
    assert client.get(url + "/chunks", headers=claims()).status_code == 404
    assert ask(client, "Overtime approval?")["refused"]
    assert ask(client, "Overtime authorization?")["refused"]
    with sqlite3.connect(database) as db:
        for table in ("documents", "chunks", "chunk_index", "chunk_vectors"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    reuploaded = upload(client, "overtime.md", original).json()
    assert not reuploaded["duplicate"] and reuploaded["id"] != uploaded["id"]


def test_upload_rolls_back_after_vector_write_failure_and_retries(client, database):
    original = b"Overtime approval requires review."
    with sqlite3.connect(database) as db:
        db.execute("""
            CREATE TRIGGER block_vector BEFORE INSERT ON chunk_vectors
            BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END
        """)
    assert upload(client, "overtime.md", original).status_code == 503
    with sqlite3.connect(database) as db:
        for table in ("documents", "chunks", "chunk_index", "chunk_vectors"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
        db.execute("DROP TRIGGER block_vector")
    assert upload(client, "overtime.md", original).json()["duplicate"] is False
    assert not ask(client, "Overtime authorization?")["refused"]
