"""Minimal client for OpenAI-compatible chat completion APIs."""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def _load_dotenv(path: str = ".env") -> None:
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as env_file:
        for raw_line in env_file:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


@dataclass(frozen=True)
class LLMConfig:
    base_url: str
    api_key: str
    model: str
    timeout_seconds: float = 120.0
    temperature: float = 0.2

    @classmethod
    def from_env(cls) -> "LLMConfig":
        _load_dotenv()
        base_url = os.getenv("LLM_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/")
        model = os.getenv("LLM_MODEL", "qwen3:4b").strip()
        if not base_url:
            raise ValueError("LLM_BASE_URL cannot be empty")
        if not model:
            raise ValueError("LLM_MODEL cannot be empty")
        return cls(
            base_url=base_url,
            api_key=os.getenv("LLM_API_KEY", "ollama"),
            model=model,
            timeout_seconds=float(os.getenv("LLM_TIMEOUT", "120")),
            temperature=float(os.getenv("LLM_TEMPERATURE", "0.2")),
        )


class LLMError(RuntimeError):
    pass


class LLMClient:
    def __init__(self, config: LLMConfig | None = None) -> None:
        self.config = config or LLMConfig.from_env()

    def _request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {self.config.api_key}",
        }
        body = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        request = Request(
            f"{self.config.base_url}/{path.lstrip('/')}",
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urlopen(request, timeout=self.config.timeout_seconds) as response:
                raw = response.read().decode("utf-8")
        except HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise LLMError(f"Model service returned HTTP {exc.code}: {detail[:500]}") from exc
        except (URLError, TimeoutError, OSError) as exc:
            raise LLMError(
                f"Cannot reach model service at {self.config.base_url}. "
                "Check the base URL, network and service status."
            ) from exc

        try:
            result = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise LLMError(f"Model service returned invalid JSON: {raw[:200]}") from exc
        if not isinstance(result, dict):
            raise LLMError("Model service returned an unexpected response")
        return result

    def list_models(self) -> list[str]:
        result = self._request("GET", "models")
        items = result.get("data", [])
        if not isinstance(items, list):
            raise LLMError("The /models response has no valid data list")
        return [str(item["id"]) for item in items if isinstance(item, dict) and item.get("id")]

    def chat(self, messages: list[dict[str, Any]], *, model: str | None = None) -> str:
        result = self._request(
            "POST",
            "chat/completions",
            {
                "model": model or self.config.model,
                "messages": messages,
                "temperature": self.config.temperature,
                "stream": False,
            },
        )
        choices = result.get("choices")
        if not isinstance(choices, list) or not choices:
            raise LLMError("The chat response has no choices")
        first = choices[0]
        message = first.get("message") if isinstance(first, dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, str):
            raise LLMError("The chat response has no text message content")
        return content


def main() -> int:
    parser = argparse.ArgumentParser(description="Test an OpenAI-compatible model endpoint")
    parser.add_argument("--check", action="store_true", help="list models from the endpoint")
    parser.add_argument("--message", help="send a test message")
    parser.add_argument("--model", help="temporarily override LLM_MODEL")
    args = parser.parse_args()
    try:
        client = LLMClient()
        if args.message is not None:
            print(f"Endpoint: {client.config.base_url}")
            print(f"Model: {args.model or client.config.model}")
            answer = client.chat(
                [
                    {"role": "system", "content": "Answer using only known facts. If unsure, say so."},
                    {"role": "user", "content": args.message},
                ],
                model=args.model,
            )
            print("\nModel response:\n" + answer)
        else:
            models = client.list_models()
            print(f"Connected: {client.config.base_url}")
            print(f"Available models: {', '.join(models) if models else '(none returned)'}")
            print(f"Configured model: {args.model or client.config.model}")
            if not args.check:
                print('Connection check passed. Use --message "..." for a test chat.')
        return 0
    except (LLMError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
