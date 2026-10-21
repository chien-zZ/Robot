import httpx

from app.chat import ModelProviderError, OpenAICompatibleProvider


def test_provider_parses_openai_compatible_sse() -> None:
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["authorization"] = request.headers.get("Authorization")
        captured["url"] = str(request.url)
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(
                b'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'
                b'data: {"choices":[{"delta":{"content":" world"}}]}\n\n'
                b"data: [DONE]\n\n"
            ),
        )

    def client_factory(**kwargs):
        return httpx.Client(transport=httpx.MockTransport(handler), **kwargs)

    provider = OpenAICompatibleProvider(
        base_url="https://model.example/v1",
        api_key="test-secret",
        model="test-model",
        client_factory=client_factory,
    )

    assert list(provider.stream_chat([{"role": "user", "content": "hello"}])) == ["hello", " world"]
    assert captured["authorization"] == "Bearer test-secret"
    assert captured["url"] == "https://model.example/v1/chat/completions"


def test_provider_does_not_expose_error_body_or_credentials() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, text="invalid token test-secret")

    provider = OpenAICompatibleProvider(
        base_url="https://model.example/v1",
        api_key="test-secret",
        model="test-model",
        client_factory=lambda **kwargs: httpx.Client(
            transport=httpx.MockTransport(handler), **kwargs
        ),
    )

    try:
        list(provider.stream_chat([{"role": "user", "content": "hello"}]))
    except ModelProviderError as exc:
        message = str(exc)
    else:
        raise AssertionError("Expected provider request to fail")

    assert "401" in message
    assert "test-secret" not in message
    assert "invalid token" not in message


def test_provider_parses_non_streaming_json_response() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"skills":["Python"]}'}}]},
        )

    provider = OpenAICompatibleProvider(
        base_url="https://model.example/v1",
        api_key="test-secret",
        model="test-model",
        client_factory=lambda **kwargs: httpx.Client(
            transport=httpx.MockTransport(handler), **kwargs
        ),
    )

    result = provider.complete_json([{"role": "user", "content": "parse"}])
    assert result == {"skills": ["Python"]}
