import hmac
import os
import re
import psycopg
from contextlib import asynccontextmanager

from anyio import CapacityLimiter, Event, create_task_group, sleep, to_thread
from fastapi import Depends, FastAPI, HTTPException, Request
from myproject_model_settings import ModelSettingsError

from .agent_trace import drain_trace_cleanup, trace_request
from .db import require_current
from .model_settings import MODEL_FIELDS, ModelKind, settings_store
from .runs_store import RunStore, run_engine
from . import model_routes
from . import library_routes
from . import library_read_routes
from . import ask_routes
from . import workflow_routes
from .http_contract import (
    IDENTIFIER,
)
from .documents import ingest as ingest
from .documents import remove_document as remove_document
from .documents import replace_document as replace_document
from .http_contract import Caller as Caller


def travel_demo_enabled() -> bool:
    return os.getenv("ROBOT_TRAVEL_DEMO") == "1"


def _travel_ticket_config(service_token: str):
    if not travel_demo_enabled():
        return None, {}
    from . import travel_ticket

    return travel_ticket, travel_ticket.credentials(service_token)


def create_app(database: str, service_token: str, *, cleanup_owner: Event | None = None) -> FastAPI:
    if not re.fullmatch(r"[!-~]{24,256}", service_token):
        raise ValueError("Configure a service token containing 24–256 printable ASCII characters")
    expected = f"Bearer {service_token}".encode("ascii")
    travel_ticket, travel_tokens = _travel_ticket_config(service_token)
    require_current(database)
    model_store = settings_store()
    ingestion_limit = CapacityLimiter(2)
    run_store = RunStore(run_engine(database))

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            async with create_task_group() as tasks:
                tasks.start_soon(retry_trace_cleanup)
                try:
                    yield
                finally:
                    tasks.cancel_scope.cancel()
        finally:
            run_store.engine.dispose()

    async def retry_trace_cleanup():
        if cleanup_owner is not None:
            await cleanup_owner.wait()
        while True:
            await to_thread.run_sync(drain_trace_cleanup, database)
            await sleep(5)

    app = FastAPI(title="MyProject KB", lifespan=lifespan)

    @app.middleware("http")
    async def agent_trace(request, call_next):
        route = request.url.path
        authorization = request.headers.get("authorization", "").encode("latin-1")
        if travel_tokens and (route == travel_ticket.PREFIX or route.startswith(travel_ticket.PREFIX + "/")):
            if any(hmac.compare_digest(authorization, token) for token in travel_tokens.values()):
                response = await trace_request(
                    database, None, travel_ticket.PREFIX, lambda: call_next(request),
                )
            else:
                response = await call_next(request)
            response.headers["Cache-Control"] = "no-store"
            return response
        if route not in {"/v1/ask", "/v1/evidence", "/v1/admin/models/chat/test", "/v1/admin/models/embedding/test"}:
            return await call_next(request)
        if not hmac.compare_digest(authorization, expected):
            return await call_next(request)
        return await trace_request(
            database, request.headers.get("x-robot-trace-id"),
            route, lambda: call_next(request),
        )

    def authenticate(request: Request) -> Caller:
        authorization = request.headers.getlist("authorization")
        if len(authorization) != 1 or not hmac.compare_digest(
            authorization[0].encode("latin-1"), expected
        ):
            raise HTTPException(
                401, "Service authentication required", headers={"WWW-Authenticate": "Bearer"}
            )
        claims = []
        for header in ("x-kb-workspace", "x-kb-principal", "x-kb-role"):
            values = request.headers.getlist(header)
            if len(values) != 1 or not IDENTIFIER.fullmatch(values[0]):
                raise HTTPException(400, "Invalid caller claims")
            claims.append(values[0])
        if claims[2] not in ("reader", "writer"):
            raise HTTPException(400, "Invalid caller role")
        return Caller(*claims)

    caller_dependency = Depends(authenticate)

    def load_models(*kinds: ModelKind):
        """业务请求按需获取最新配置，一次读取后固定用于该次请求。"""
        try:
            return model_store.read_many(*(MODEL_FIELDS[kind] for kind in kinds))
        except (ModelSettingsError, OSError):
            raise HTTPException(503, "Model settings unavailable") from None

    @app.get("/healthz")
    def health() -> dict:
        return {"status": "ok"}

    @app.get("/readyz")
    def ready() -> dict:
        try:
            require_current(database)
        except (OSError, RuntimeError, psycopg.Error, ValueError) as exc:
            raise HTTPException(503, "Knowledge base unavailable") from exc
        return {"status": "ok"}

    model_routes.register(app, caller_dependency, load_models, model_store)
    library_routes.register(app, caller_dependency, database, load_models, ingestion_limit)
    library_routes.register_batch(app, caller_dependency, database)
    library_routes.register_edits(app, caller_dependency, database, load_models, ingestion_limit)
    library_read_routes.register(app, caller_dependency, database)
    ask_routes.register(app, caller_dependency, database, load_models, validation_engine=run_store.engine)
    workflow_routes.register(app, caller_dependency, database, run_store)
    if travel_tokens:
        travel_ticket.register(app, database, run_store, travel_tokens)
    return app
