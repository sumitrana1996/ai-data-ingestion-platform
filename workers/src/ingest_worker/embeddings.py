"""Embedding providers sit behind one small interface so a model can be swapped or
re-indexed without touching the pipeline. The model id is stored with every vector."""

from __future__ import annotations

import hashlib
import math
import struct
from collections.abc import Sequence
from typing import Protocol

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
