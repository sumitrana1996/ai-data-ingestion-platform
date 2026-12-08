import random

BASE_SECONDS = 5.0
CAP_SECONDS = 15 * 60.0


def retry_delay(attempt: int, retry_after: float | None = None, rng: random.Random | None = None) -> float:
    """Exponential backoff with full jitter; honours a server's Retry-After when larger."""
    rng = rng or random.Random()  # noqa: S311 - jitter, not security
    ceiling = min(CAP_SECONDS, BASE_SECONDS * (2 ** max(attempt - 1, 0)))
    delay = rng.uniform(ceiling / 2, ceiling)
    if retry_after is not None:
        delay = max(delay, retry_after)
    return min(delay, CAP_SECONDS)
