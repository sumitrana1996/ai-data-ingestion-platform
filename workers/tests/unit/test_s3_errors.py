import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

from ingest_worker.errors import AuthError, ConfigError, TransientError
from ingest_worker.s3_processor import S3Config, map_client_error


def client_error(code: str, status: int = 400, headers: dict[str, str] | None = None) -> ClientError:
    return ClientError(
        {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status, "HTTPHeaders": headers or {}}}, "Op"
    )


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (client_error("AccessDenied", 403), AuthError),
        (client_error("InvalidAccessKeyId", 403), AuthError),
        (client_error("SignatureDoesNotMatch", 403), AuthError),
        (client_error("NoSuchBucket", 404), ConfigError),
        (client_error("404", 404), ConfigError),
        (client_error("SlowDown", 503), TransientError),
        (client_error("InternalError", 500), TransientError),
        (client_error("Whatever", 429), TransientError),
        (EndpointConnectionError(endpoint_url="https://s3.example"), TransientError),
    ],
)
def test_boto_errors_map_to_job_error_classes(error: Exception, expected: type[Exception]) -> None:
    assert isinstance(map_client_error(error), expected)


def test_throttling_keeps_retry_after() -> None:
    mapped = map_client_error(client_error("SlowDown", 503, {"retry-after": "12"}))
    assert isinstance(mapped, TransientError) and mapped.retry_after == 12


def test_unknown_errors_pass_through_unchanged() -> None:
    err = ValueError("bug")
    assert map_client_error(err) is err


def test_config_requires_a_bucket_and_applies_defaults() -> None:
    with pytest.raises(ConfigError) as err:
        S3Config.parse({"prefix": "x/"})
    assert err.value.code == "bucket_missing"
    cfg = S3Config.parse({"bucket": "b"})
    assert (cfg.prefix, cfg.region, cfg.endpoint) == ("", "us-east-1", None)
