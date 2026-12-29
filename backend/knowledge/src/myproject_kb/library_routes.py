import logging

import psycopg

from anyio import to_thread
from fastapi import HTTPException, Request, Response
from pydantic import ValidationError

from .agent_trace import drain_trace_cleanup, enqueue_trace_cleanup
from .db import write_transaction
from .embedding import (
    EmbeddingClient,
    EmbeddingUnavailable,
)
from .parsing import ParseFailure
from .library_batch import delete_selection, move_selection, preview_delete
from .folders import (
    delete_folder_tree,
    folder_delete_preview,
    list_folders,
    rename_folder,
)
from .http_contract import (
    BatchDelete,
    BatchMove,
    BatchSelection,
    Visibility,
    Caller,
    EditFolder,
    FolderRequest,
    PreflightRequest,
    EditDocument,
    read_body,
    read_document_body,
)
from .documents import (
    browse_library,
    display_name,
    ingest,
    insert_folder,
    library_document,
    owned_document,
    preflight_batch,
    remove_document,
    replace_document,
    require_folder,
    require_writer,
    valid_file_type,
)

LOG = logging.getLogger(__name__)


def register(app, caller_dependency, database, load_models, ingestion_limit) -> None:
    @app.get("/v1/library")
    def library(caller: Caller = caller_dependency, folder_id: str | None = None) -> dict:
        try:
            return browse_library(database, caller, folder_id)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.get("/v1/folders")
    def folders(caller: Caller = caller_dependency) -> list[dict]:
        try:
            return list_folders(database, caller)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.post("/v1/folders", status_code=201)
    async def create_folder(request: Request, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        data = await read_body(request, 8192)
        try:
            payload = FolderRequest.model_validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid folder") from exc
        name = display_name(payload.name)
        try:
            return await to_thread.run_sync(
                insert_folder, database, caller, payload.parent_id, name
            )
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.patch("/v1/folders/{folder_id}")
    async def edit_folder(folder_id: str, request: Request, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        data = await read_body(request, 8192)
        try:
            payload = EditFolder.model_validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid folder") from exc
        name = display_name(payload.name)
        try:
            return await to_thread.run_sync(rename_folder, database, caller, folder_id, name)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.get("/v1/folders/{folder_id}/delete-preview")
    def preview_delete_folder(folder_id: str, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        try:
            return folder_delete_preview(database, caller, folder_id)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.post("/v1/documents/preflight")
    async def preflight(request: Request, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        data = await read_body(request, 128 * 1024)
        try:
            payload = PreflightRequest.model_validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid preflight request") from exc
        try:
            return await to_thread.run_sync(preflight_batch, database, caller, payload)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.post("/v1/documents")
    async def upload(
        request: Request,
        caller: Caller = caller_dependency,
        filename: str = "",
        visibility: Visibility = "private",
        folder_id: str | None = None,
    ) -> dict:
        require_writer(caller)
        valid_file_type(filename)
        embedding = EmbeddingClient.from_configuration(
            (await to_thread.run_sync(load_models, "embedding"))[0]
        )
        async with ingestion_limit:
            data = await read_document_body(request, filename)
            try:
                return await to_thread.run_sync(
                    ingest, database, caller, filename, visibility, data, folder_id, embedding
                )
            except ParseFailure as exc:
                raise HTTPException(422, str(exc)) from exc
            except EmbeddingUnavailable as exc:
                raise HTTPException(503, "Embedding service unavailable") from exc
            except (OSError, RuntimeError, psycopg.Error) as exc:
                LOG.warning("Document upload failed: category=%s sqlstate=%s", type(exc).__name__,
                            getattr(exc, "sqlstate", None) or "none")
                raise HTTPException(503, "Knowledge base unavailable") from exc


def cleanup_status(database, response):
    response.headers["X-KB-Trace-Cleanup"] = "complete" if drain_trace_cleanup(database) else "pending"


def register_batch(app, caller_dependency, database) -> None:
    async def execute(request, response, caller, schema, action):
        require_writer(caller)
        try:
            payload = schema.model_validate_json(await read_body(request, 1024 * 1024))
        except ValidationError as exc:
            raise HTTPException(422, "Invalid library selection request") from exc
        except HTTPException as exc:
            if exc.status_code == 413:
                raise HTTPException(413, "Library selection request is too large") from exc
            raise
        try:
            result, cleanup = await to_thread.run_sync(action, database, caller, payload)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc
        if cleanup:
            await to_thread.run_sync(cleanup_status, database, response)
        return result

    @app.post("/v1/library/batch/move")
    async def batch_move(request: Request, response: Response, caller: Caller = caller_dependency) -> dict:
        return await execute(request, response, caller, BatchMove, move_selection)

    @app.post("/v1/library/batch/delete-preview")
    async def batch_preview(request: Request, response: Response, caller: Caller = caller_dependency) -> dict:
        return await execute(request, response, caller, BatchSelection, preview_delete)

    @app.post("/v1/library/batch/delete")
    async def batch_delete(request: Request, response: Response, caller: Caller = caller_dependency) -> dict:
        return await execute(request, response, caller, BatchDelete, delete_selection)


def register_edits(app, caller_dependency, database, load_models, ingestion_limit) -> None:
    @app.patch("/v1/documents/{document_id}")
    async def edit(document_id: str, request: Request, response: Response, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        data = await read_body(request, 8192)
        try:
            payload = EditDocument.model_validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid document metadata") from exc
        if not payload.model_fields_set:
            raise HTTPException(422, "Invalid document metadata")
        name = display_name(payload.name) if "name" in payload.model_fields_set else None

        def update_metadata() -> dict:
            try:
                with write_transaction(database) as db:
                    previous = owned_document(db, caller, document_id)
                    folder_id = (
                        payload.folder_id
                        if "folder_id" in payload.model_fields_set
                        else previous["folder_id"]
                    )
                    require_folder(db, caller, folder_id)
                    # 展示名称独立于引用所用的源文件名，移动或改名不改变证据。
                    row = db.execute(
                        """
                        UPDATE documents SET display_name = coalesce(%s, display_name), folder_id = %s
                        WHERE id = %s RETURNING id, filename, display_name, folder_id, visibility, owner
                        """,
                        (name, folder_id, document_id),
                    ).fetchone()
                    if "folder_id" in payload.model_fields_set:
                        enqueue_trace_cleanup(db)
                    return library_document(row, caller)
            except (OSError, RuntimeError, psycopg.Error) as exc:
                raise HTTPException(503, "Knowledge base unavailable") from exc

        result = await to_thread.run_sync(update_metadata)
        if "folder_id" in payload.model_fields_set:
            await to_thread.run_sync(cleanup_status, database, response)
        return result

    @app.put("/v1/documents/{document_id}")
    async def replace(
        document_id: str, request: Request, response: Response, caller: Caller = caller_dependency, filename: str = ""
    ) -> dict:
        require_writer(caller)
        valid_file_type(filename)
        embedding = EmbeddingClient.from_configuration(
            (await to_thread.run_sync(load_models, "embedding"))[0]
        )
        async with ingestion_limit:
            data = await read_document_body(request, filename)
            try:
                result = await to_thread.run_sync(
                    replace_document, database, caller, document_id, filename, data, embedding
                )
                await to_thread.run_sync(cleanup_status, database, response)
                return result
            except ParseFailure as exc:
                raise HTTPException(422, str(exc)) from exc
            except EmbeddingUnavailable as exc:
                raise HTTPException(503, "Embedding service unavailable") from exc
            except (OSError, RuntimeError, psycopg.Error) as exc:
                raise HTTPException(503, "Knowledge base unavailable") from exc

    @app.delete("/v1/folders/{folder_id}", status_code=204)
    def delete_folder(folder_id: str, caller: Caller = caller_dependency) -> Response:
        require_writer(caller)
        try:
            removed = delete_folder_tree(database, caller, folder_id, remove_document)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc
        response = Response(status_code=204)
        if removed:
            cleanup_status(database, response)
        return response

    @app.delete("/v1/documents/{document_id}", status_code=204)
    def delete(document_id: str, caller: Caller = caller_dependency) -> Response:
        require_writer(caller)
        try:
            with write_transaction(database) as db:
                owned_document(db, caller, document_id)
                remove_document(db, document_id)
        except (OSError, RuntimeError, psycopg.Error) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc
        response = Response(status_code=204)
        cleanup_status(database, response)
        return response
