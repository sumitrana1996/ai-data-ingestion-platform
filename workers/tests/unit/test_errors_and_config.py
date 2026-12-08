import pytest
from pydantic import ValidationError

from ingest_worker.config import Settings
from ingest_worker.errors import AuthError, ConfigError, JobError, TransientError


@pytest.mark.parametrize(
    ("error", "code", "retryable"),
    [
        (JobError("x"), "job_error", True),
        (TransientError("x"), "transient_error", True),
        (ConfigError("x"), "configuration_error", False),
        (AuthError("x"), "authentication_error", False),
    ],
)
def test_error_classes_carry_default_codes_and_retry_policy(error: JobError, code: str, retryable: bool) -> None:
    assert (error.code, error.retryable) == (code, retryable)


def test_error_code_can_be_overridden_per_instance() -> None:
    err = ConfigError("No such bucket", code="bucket_not_found")
    assert err.code == "bucket_not_found"
    assert ConfigError("x").code == "configuration_error"  # class default untouched


def test_transient_error_keeps_retry_after() -> None:
    assert TransientError("x", retry_after=30).retry_after == 30


def test_settings_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://x")
    s = Settings()  # type: ignore[call-arg]
    assert (s.concurrency, s.lease_seconds) == (2, 120)
    assert s.worker_id  # hostname-pid


def test_settings_reject_unsafe_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://x")
    monkeypatch.setenv("WORKER_LEASE_SECONDS", "5")
    with pytest.raises(ValidationError):
        Settings()  # type: ignore[call-arg]


def test_settings_require_a_database_url(monkeypatch: pytest.MonkeyPatch, tmp_path: pytest.TempPathFactory) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.chdir(tmp_path)  # no stray .env
    with pytest.raises(ValidationError):
        Settings()  # type: ignore[call-arg]
