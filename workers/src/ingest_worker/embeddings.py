"""Embedding providers sit behind one small interface so a model can be swapped or
re-indexed without touching the pipeline. The model id is stored with every vector."""

from __future__ import annotations

import hashlib
import math
import struct
from collections.abc import Sequence
from typing import Protocol

import httpx

from .errors import AuthError, ConfigError, TransientError


class Embedder(Protocol):
    model_id: str
    dimensions: int

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        """Returns one vector per text, in order. Raises TransientError, AuthError or ConfigError."""
        ...


class FakeEmbedder:
    """Deterministic, offline embedder for tests and local development.

    Texts that share words get similar vectors, so search tests are meaningful
    without calling a paid API. Not for production use.
    """

    model_id = "fake/hash-embedding"

    def __init__(self, dimensions: int = 64) -> None:
        self.dimensions = dimensions

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        return [self._one(t) for t in texts]

    def _one(self, text: str) -> list[float]:
        vec = [0.0] * self.dimensions
        for word in text.lower().split():
            digest = hashlib.sha256(word.strip(".,;:!?()[]\"'").encode()).digest()
            index = struct.unpack(">I", digest[:4])[0] % self.dimensions
            vec[index] += 1.0
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        return [v / norm for v in vec]


def batched[T](items: Sequence[T], size: int) -> list[Sequence[T]]:
    if size < 1:
        raise ValueError("size must be >= 1")
    return [items[i : i + size] for i in range(0, len(items), size)]


def classify_http_error(status: int, retry_after: float | None = None) -> Exception:
    """Maps an embedding API's HTTP status to the error class the job queue understands."""
    if status in (401, 403):
        return AuthError("Embedding provider rejected the API key", code="embedding_auth_failed")
    if status == 429:
        return TransientError("Embedding provider rate limit", code="embedding_rate_limited", retry_after=retry_after)
    if status >= 500 or status == 408:
        return TransientError(f"Embedding provider error ({status})", code="embedding_unavailable")
    return ConfigError(f"Embedding provider rejected the request ({status})", code="embedding_bad_request")


class OpenAIEmbedder:
    """OpenAI embeddings API (or any server that speaks the same protocol)."""

    def __init__(
        self,
        api_key: str,
        model: str = "text-embedding-3-small",
        dimensions: int = 1536,
        base_url: str = "https://api.openai.com/v1",
        client: httpx.Client | None = None,
    ) -> None:
        if not api_key:
            raise ConfigError("OPENAI_API_KEY is not set", code="embedding_key_missing")
        self.model_id = f"openai/{model}"
        self.dimensions = dimensions
        self._model = model
        self._url = f"{base_url.rstrip('/')}/embeddings"
        self._client = client or httpx.Client(timeout=httpx.Timeout(60.0, connect=10.0))
        self._headers = {"Authorization": f"Bearer {api_key}"}

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        try:
            response = self._client.post(
                self._url,
                headers=self._headers,
                json={"model": self._model, "input": list(texts), "dimensions": self.dimensions},
            )
        except httpx.TransportError as err:
            raise TransientError(
                f"Could not reach the embedding provider ({type(err).__name__})", code="embedding_unreachable"
            ) from err
        if response.status_code != 200:
            retry_after = response.headers.get("retry-after")
            raise classify_http_error(response.status_code, float(retry_after) if retry_after else None)
        data = sorted(response.json()["data"], key=lambda item: item["index"])
        vectors = [item["embedding"] for item in data]
        if len(vectors) != len(texts) or any(len(v) != self.dimensions for v in vectors):
            raise TransientError("Embedding provider returned an unexpected response", code="embedding_bad_response")
        return vectors
