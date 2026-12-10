from typing import Annotated
from urllib.parse import quote

from fastapi import HTTPException, Query, Response

from .db import connect
from .search import VISIBLE
from .http_contract import (
    Caller,
    DocumentLocation,
)
from .documents import (
    visible_chunk_page,
    visible_chunks,
)


def register(app, caller_dependency, database) -> None:
    @app.get("/v1/documents/{document_id}/location")
    def location(
        document_id: str, response: Response, caller: Caller = caller_dependency
    ) -> DocumentLocation:
        """按当前读权限查找文档所在分类，根目录返回空值。"""
        with connect(database, readonly=True) as db:
            row = db.execute(
                f"SELECT d.folder_id FROM documents d WHERE d.id = %s AND {VISIBLE}",
                (document_id, *caller.acl),
            ).fetchone()
        if row is None:
            raise HTTPException(404, "Document not found", headers={"Cache-Control": "no-store"})
        response.headers["Cache-Control"] = "no-store"
        return DocumentLocation(folder_id=row["folder_id"])

    @app.get("/v1/documents/{document_id}/chunks")
    def chunks(
        document_id: str,
        caller: Caller = caller_dependency,
        limit: Annotated[int | None, Query(ge=1, le=3)] = None,
    ) -> list[dict]:
        """返回可读文档的完整片段列表，或按序返回预览所需的片段。"""
        return visible_chunks(database, caller, document_id, None, limit=limit)

    @app.get("/v1/documents/{document_id}/chunks/page")
    def chunk_page(
        document_id: str,
        response: Response,
        caller: Caller = caller_dependency,
        cursor: str | None = None,
    ) -> dict:
        """每次最多返回三个可读片段；无后续片段时游标为空。"""
        response.headers["Cache-Control"] = "no-store"
        return visible_chunk_page(database, caller, document_id, cursor)

    @app.get("/v1/documents/{document_id}/chunks/{ordinal}")
    def chunk(document_id: str, ordinal: int, caller: Caller = caller_dependency) -> dict:
        return visible_chunks(database, caller, document_id, ordinal)[0]

    @app.get("/v1/documents/{document_id}/source")
    def source(document_id: str, caller: Caller = caller_dependency) -> Response:
        with connect(database) as db:
            row = db.execute(
                """
                SELECT filename, original FROM documents
                WHERE id = %s AND workspace = %s AND (visibility = 'workspace' OR owner = %s)
                """,
                (document_id, *caller.acl),
            ).fetchone()
        if row is None:
            raise HTTPException(404, "Document not found")
        filename = quote(row["filename"], safe="")
        return Response(
            row["original"],
            media_type="application/octet-stream",
            headers={
                "Content-Disposition": f"attachment; filename*=UTF-8''{filename}",
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
            },
        )
