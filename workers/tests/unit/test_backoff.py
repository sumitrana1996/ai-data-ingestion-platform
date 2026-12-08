import random

from ingest_worker.backoff import CAP_SECONDS, retry_delay


def test_grows_exponentially_within_jitter_bounds() -> None:
    rng = random.Random(1)
    assert 2.5 <= retry_delay(1, rng=rng) <= 5
    assert 10 <= retry_delay(3, rng=rng) <= 20


def test_is_capped() -> None:
    assert retry_delay(50) <= CAP_SECONDS


def test_honours_retry_after() -> None:
    assert retry_delay(1, retry_after=60) >= 60
