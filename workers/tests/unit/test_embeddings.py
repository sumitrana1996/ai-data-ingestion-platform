import math

import pytest

from ingest_worker.embeddings import FakeEmbedder, batched, classify_http_error
from ingest_worker.errors import AuthError, ConfigError, TransientError


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))


def test_fake_embedder_is_deterministic_normalized_and_sized() -> None:
    e = FakeEmbedder(32)
    v1, v2 = e.embed(["hello world"])[0], e.embed(["hello world"])[0]
    assert v1 == v2 and len(v1) == 32
    assert math.isclose(sum(x * x for x in v1), 1.0)


def test_texts_sharing_words_are_closer_than_unrelated_texts() -> None:
    e = FakeEmbedder()
    query, related, unrelated = e.embed(["refund policy for orders", "our refund policy", "office parking rules"])
    assert cosine(query, related) > cosine(query, unrelated)


def test_empty_text_does_not_divide_by_zero() -> None:
    assert FakeEmbedder(8).embed([""])[0] == [0.0] * 8


def test_batched_splits_in_order() -> None:
    assert batched([1, 2, 3, 4, 5], 2) == [[1, 2], [3, 4], [5]]
    assert batched([], 3) == []
    with pytest.raises(ValueError, match="size"):
        batched([1], 0)


@pytest.mark.parametrize(
    ("status", "kind"),
    [
        (401, AuthError),
        (403, AuthError),
        (429, TransientError),
        (500, TransientError),
        (503, TransientError),
        (408, TransientError),
        (400, ConfigError),
        (404, ConfigError),
    ],
)
def test_http_statuses_map_to_job_error_classes(status: int, kind: type[Exception]) -> None:
    assert isinstance(classify_http_error(status), kind)


def test_rate_limit_keeps_retry_after() -> None:
    err = classify_http_error(429, retry_after=42)
    assert isinstance(err, TransientError) and err.retry_after == 42
