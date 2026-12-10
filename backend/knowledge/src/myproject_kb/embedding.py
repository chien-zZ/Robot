"""嵌入服务协议及稠密索引写入。"""

import hashlib
import json
import math
import struct
from collections.abc import Sequence
from dataclasses import dataclass, field
from http.client import HTTPException
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from myproject_model_settings import ModelConfiguration

from .db import Connection
from .agent_trace import record

BATCH_SIZE = 64
MAX_DIMENSIONS = 8192
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}
# 以 IEEE 754 小端 float32 常驻内存和数据库，避免整本书保留数千万个 Python 浮点对象。
Vector = bytes


class EmbeddingUnavailable(RuntimeError):
    """服务失败、协议异常或返回的维度不一致。"""


class NoRedirect(HTTPRedirectHandler):
    """阻止原文、提问和凭证被转发给另一个地址。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def parse_vectors(payload: bytes, count: int) -> list[Vector]:
    """按索引重排，校验批次完整性并归一化，便于直接用点积比较。"""
    data = json.loads(payload)["data"]
    if not isinstance(data, list) or len(data) != count:
        raise ValueError("Invalid embedding batch")
    vectors: dict[int, Vector] = {}
    dimensions = None
    for row in data:
        index, vector = row["index"], row["embedding"]
        if type(index) is not int or not 0 <= index < count or index in vectors:
            raise ValueError("Invalid embedding index")
        if not isinstance(vector, list) or not 1 <= len(vector) <= MAX_DIMENSIONS:
            raise ValueError("Invalid embedding dimensions")
        if dimensions is not None and len(vector) != dimensions:
            raise ValueError("Inconsistent embedding dimensions")
        dimensions = len(vector)
        if any(type(value) not in (int, float) or not math.isfinite(value) for value in vector):
            raise ValueError("Invalid embedding component")
        norm = math.hypot(*vector)
        if not math.isfinite(norm) or norm == 0:
            raise ValueError("Invalid embedding norm")
        vectors[index] = struct.pack(f"<{dimensions}f", *(value / norm for value in vector))
    return [vectors[index] for index in range(count)]


@dataclass(frozen=True)
class EmbeddingClient:
    base_url: str
    model: str
    api_key: str = field(repr=False)

    @classmethod
    def from_configuration(cls, settings: ModelConfiguration) -> "EmbeddingClient | None":
        if not settings.enabled:
            return None
        return cls(settings.base_url, settings.model, settings.api_key)

    @property
    def signature(self) -> str:
        # URL 和模型一起标识向量空间。换密钥不触发补建，编码协议变化则递增版本。
        identity = json.dumps([self.base_url, self.model], separators=(",", ":"))
        return "v1:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()

    def vectors(self, texts: Sequence[str], *, timeout: float = 110) -> list[Vector]:
        deadline = monotonic() + timeout
        vectors: list[Vector] = []
        for offset in range(0, len(texts), BATCH_SIZE):
            batch = texts[offset : offset + BATCH_SIZE]
            result = self._batch(batch, deadline)
            if vectors and len(result[0]) != len(vectors[0]):
                raise EmbeddingUnavailable("Embedding model changed dimensions")
            vectors.extend(result)
        return vectors

    def _batch(self, texts: Sequence[str], deadline: float) -> list[Vector]:
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body = json.dumps({"model": self.model, "input": list(texts)}).encode("utf-8")
        request = Request(self.base_url + "/embeddings", data=body, headers=headers)
        # 只使用显式配置的端点。错误正文、密钥、原文及向量均不进入应用日志。
        opener = build_opener(ProxyHandler({}), NoRedirect())
        for attempt in range(2):
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            started = monotonic()
            detail = {"attempt": attempt + 1, "count": len(texts)}
            record("embedding.request", "submitted", **detail)
            try:
                with opener.open(request, timeout=min(30, remaining)) as response:
                    payload = bytearray()
                    while block := response.read1(65536):
                        payload.extend(block)
                        if len(payload) > MAX_RESPONSE_BYTES or monotonic() >= deadline:
                            raise ValueError("Embedding response limit exceeded")
                    if monotonic() >= deadline:
                        break
                    vectors = parse_vectors(payload, len(texts))
                    record("embedding.response", "received", **detail, dimensions=vector_dimensions(vectors[0]),
                           ms=round((monotonic() - started) * 1000))
                    return vectors
            except HTTPError as exc:
                record("embedding.response", "http_error", **detail, http=exc.code)
                exc.close()
                if exc.code not in RETRYABLE_STATUS:
                    break
            except (URLError, OSError, HTTPException):
                record("embedding.response", "network_error", **detail)
            except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
                record("embedding.response", "invalid_response", **detail)
                break
            if attempt == 0 and deadline - monotonic() > 0.25:
                sleep(0.25)
        raise EmbeddingUnavailable("Embedding service unavailable") from None


def check_dimensions(db: Connection, signature: str, dimensions: int) -> None:
    if db.execute(
        "SELECT 1 FROM chunk_embeddings WHERE signature = %s AND dimensions <> %s LIMIT 1",
        (signature, dimensions),
    ).fetchone():
        raise EmbeddingUnavailable("Embedding model changed dimensions")


def store_vector(db: Connection, chunk_id: int, signature: str, vector: Vector) -> int:
    """要求调用者已持有写事务并校验同一签名的维度。"""
    return db.execute(
        """
        INSERT INTO chunk_embeddings (chunk_id, signature, dimensions, vector)
        VALUES (%s, %s, %s, %s::vector) ON CONFLICT (chunk_id, signature) DO NOTHING
        """,
        (chunk_id, signature, vector_dimensions(vector), vector_literal(vector)),
    ).rowcount


def vector_dimensions(vector: Vector) -> int:
    return len(vector) // 4


def vector_literal(vector: Vector) -> str:
    return json.dumps(struct.unpack(f"<{vector_dimensions(vector)}f", vector), separators=(",", ":"))
