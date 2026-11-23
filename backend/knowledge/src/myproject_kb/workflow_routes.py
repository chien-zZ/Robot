import hashlib
import json
import re
from functools import partial

from anyio import to_thread
from fastapi import HTTPException, Request, Response
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from .checklist import FORMAT, ChecklistTooLarge, prepare_checklist, read_checklist, read_source
from .runs_store import RunStore, RunStoreUnavailable
from .workflow import TOOL_FAILURES, run_workflow, visible_evidence
from .http_contract import (
    Caller,
    ChecklistRequest,
    RUN_REQUEST,
    read_body,
)
from .documents import (
    citation,
)


def workflow_actions(database, run_store):
    def owned_citations(caller: Caller, references) -> list[dict] | None:
        rows = visible_evidence(database, caller.acl, references)
        return None if rows is None else [citation(row) for row in rows]

    def configured_store() -> RunStore:
        if run_store is None:
            raise HTTPException(503, "Workflow unavailable")
        return run_store

    def start_run(store: RunStore, caller: Caller, requirement: str) -> dict:
        try:
            run_id = store.create(caller.acl, requirement)

            def record(sequence, node, status):
                store.record(run_id, sequence, node, status)

            result = run_workflow(requirement, database, caller.acl, record)
            store.finish(run_id, result["status"], result.get("plan"), result["references"])
        except (SQLAlchemyError, RunStoreUnavailable) as exc:
            raise HTTPException(503, "Workflow unavailable") from exc
        return read_run(run_id, caller)

    def checklist_result(caller: Caller, evidence: dict) -> tuple[dict, list[dict], dict]:
        extra, rows, result = read_checklist(database, caller.acl, evidence)
        return extra, [citation(row) for row in rows], result

    def load_run(run_id: str, caller: Caller) -> dict | None:
        store = configured_store()
        try:
            return store.detail(
                caller.acl,
                run_id,
                partial(owned_citations, caller),
                partial(checklist_result, caller),
            )
        except (SQLAlchemyError, *TOOL_FAILURES) as exc:
            raise HTTPException(503, "Workflow unavailable") from exc

    def read_run(run_id: str, caller: Caller) -> dict:
        result = load_run(run_id, caller)
        if result is None:
            raise HTTPException(404, "Workflow run not found")
        return result

    def start_checklist(store: RunStore, caller: Caller, document_id: str) -> dict:
        # 替换文档会产生新编号。同一所有者、文档版本和提取规则可重用已生成的快照。
        identity = json.dumps((FORMAT, *caller.acl, document_id)).encode()
        run_id = hashlib.sha256(identity).hexdigest()[:32]
        previous = load_run(run_id, caller)
        if previous is not None:
            if previous["checklist"]["source_status"] == "unavailable":
                raise HTTPException(404, "Document not found")
            return previous
        try:
            source = read_source(database, caller.acl, document_id)
            if source is None:
                raise HTTPException(404, "Document not found")
            _, rows = source
            store.save_checklist(caller.acl, run_id, prepare_checklist(document_id, rows))
        except ChecklistTooLarge as exc:
            raise HTTPException(422, "Checklist exceeds configured limits") from exc
        except (SQLAlchemyError, *TOOL_FAILURES) as exc:
            raise HTTPException(503, "Workflow unavailable") from exc
        return read_run(run_id, caller)

    return configured_store, start_run, start_checklist, owned_citations, checklist_result, read_run


def register(app, caller_dependency, database, run_store) -> None:
    configured_store, start_run, start_checklist, owned_citations, checklist_result, read_run = (
        workflow_actions(database, run_store)
    )

    @app.post("/v1/runs", status_code=201)
    async def start(
        request: Request, response: Response, caller: Caller = caller_dependency
    ) -> dict:
        store = configured_store()
        data = await read_body(request, 8192)
        try:
            payload = RUN_REQUEST.validate_json(data)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid workflow request") from exc
        response.headers["Cache-Control"] = "no-store"
        if isinstance(payload, ChecklistRequest):
            return await to_thread.run_sync(start_checklist, store, caller, payload.document_id)
        requirement = payload.request.strip()
        if not requirement or "\x00" in requirement:
            raise HTTPException(422, "Invalid workflow request")
        return await to_thread.run_sync(start_run, store, caller, requirement)

    @app.get("/v1/runs")
    def history(response: Response, caller: Caller = caller_dependency) -> dict:
        store = configured_store()
        try:
            entries = store.list(
                caller.acl, partial(owned_citations, caller), partial(checklist_result, caller)
            )
        except (SQLAlchemyError, *TOOL_FAILURES) as exc:
            raise HTTPException(503, "Workflow unavailable") from exc
        response.headers["Cache-Control"] = "no-store"
        return {"runs": entries}

    @app.get("/v1/runs/{run_id}")
    def detail(run_id: str, response: Response, caller: Caller = caller_dependency) -> dict:
        configured_store()
        if not re.fullmatch(r"[0-9a-f]{32}", run_id):
            raise HTTPException(404, "Workflow run not found")
        response.headers["Cache-Control"] = "no-store"
        return read_run(run_id, caller)
