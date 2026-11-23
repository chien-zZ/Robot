from functools import partial

from anyio import to_thread
from fastapi import HTTPException, Request
from myproject_model_settings import ModelChange, ModelSettingsError
from pydantic import ValidationError

from .chat import ChatClient, ChatUnavailable
from .embedding import (
    EmbeddingClient,
    EmbeddingUnavailable,
)
from .model_settings import MODEL_FIELDS, ModelKind, ModelSettingsRequest
from .http_contract import (
    Caller,
    read_body,
)
from .documents import (
    require_writer,
)


def register(app, caller_dependency, load_models, model_store) -> None:
    async def read_model_change(request: Request) -> ModelChange:
        # 手动验证并返回固定错误。默认验证错误可能带回输入的 API Key。
        data = await read_body(request, 16384)
        try:
            payload = ModelSettingsRequest.model_validate_json(data)
        except ValidationError:
            raise HTTPException(422, "模型配置格式无效。") from None
        return ModelChange(
            payload.base_url,
            payload.model,
            api_key=payload.api_key.get_secret_value() if payload.api_key is not None else None,
            clear_api_key=payload.clear_api_key,
            enabled=payload.enabled,
        )

    @app.get("/v1/admin/models/{kind}")
    def read_model(kind: ModelKind, caller: Caller = caller_dependency) -> dict:
        require_writer(caller)
        return load_models(kind)[0].public()

    @app.put("/v1/admin/models/{kind}")
    async def save_model(kind: ModelKind, request: Request, caller: Caller = caller_dependency):
        require_writer(caller)
        change = await read_model_change(request)
        try:
            settings = await to_thread.run_sync(model_store.save, MODEL_FIELDS[kind], change)
        except ModelSettingsError as exc:
            raise HTTPException(422, str(exc)) from None
        except OSError:
            raise HTTPException(503, "模型配置暂时无法保存。") from None
        return settings.public()

    @app.post("/v1/admin/models/{kind}/test")
    async def test_model(kind: ModelKind, request: Request, caller: Caller = caller_dependency):
        require_writer(caller)
        change = await read_model_change(request)
        try:
            settings = await to_thread.run_sync(model_store.candidate, MODEL_FIELDS[kind], change)
            if not (settings.base_url and settings.model):
                raise ModelSettingsError("请填写基础地址与模型标识。")
            # 暂停的模型也可以连接测试。这里仅发送合成输入，不经过入库或检索。
            if kind == "embedding":
                client = EmbeddingClient(settings.base_url, settings.model, settings.api_key)
                await to_thread.run_sync(partial(client.vectors, ["连接测试"], timeout=8))
            else:
                chat = ChatClient(
                    f"{settings.base_url}/chat/completions", settings.model, settings.api_key
                )
                await chat.probe()
        except ModelSettingsError as exc:
            raise HTTPException(422, str(exc)) from None
        except (EmbeddingUnavailable, ChatUnavailable, OSError):
            return {"ok": False, "message": "模型连接失败，请检查基础地址、模型标识和凭证。"}
        return {"ok": True, "message": "模型连接正常。"}
