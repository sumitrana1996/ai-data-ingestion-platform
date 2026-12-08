import httpx
import pytest

from ingest_worker.embeddings import OpenAIEmbedder
from ingest_worker.errors import AuthError, ConfigError, TransientError


def embedder(handler: httpx.MockTransport | None = None, dimensions: int = 4) -> OpenAIEmbedder:
    client = httpx.Client(transport=handler) if handler else None
    return OpenAIEmbedder("sk-test", dimensions=dimensions, client=client)


def ok(request: httpx.Request) -> httpx.Response:
    inputs = httpx.Request("POST", "http://x", content=request.content).content
    import json

    n = len(json.loads(inputs)["input"])
    # Returned out of order on purpose: the embedder must sort by index.
    data = [{"index": i, "embedding": [float(i)] * 4} for i in range(n)][::-1]
    return httpx.Response(200, json={"data": data})


def test_sends_model_dimensions_and_key_and_orders_results() -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        import json

        seen["auth"] = request.headers["authorization"]
        seen["body"] = json.loads(request.content)
        return ok(request)

    vectors = embedder(httpx.MockTransport(handler)).embed(["a", "b", "c"])
    assert vectors == [[0.0] * 4, [1.0] * 4, [2.0] * 4]
    assert seen["auth"] == "Bearer sk-test"
    assert seen["body"] == {"model": "text-embedding-3-small", "input": ["a", "b", "c"], "dimensions": 4}


def test_model_id_names_the_provider_and_model() -> None:
    assert embedder().model_id == "openai/text-embedding-3-small"


def test_empty_input_makes_no_request() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise AssertionError("no request expected")

    assert embedder(httpx.MockTransport(boom)).embed([]) == []


@pytest.mark.parametrize(
    ("status", "kind"), [(401, AuthError), (429, TransientError), (503, TransientError), (400, ConfigError)]
)
def test_http_errors_become_job_errors(status: int, kind: type[Exception]) -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(status, headers={"retry-after": "7"}))
    with pytest.raises(kind) as err:
        embedder(transport).embed(["x"])
    if kind is TransientError and status == 429:
        assert err.value.retry_after == 7  # type: ignore[attr-defined]


def test_network_failures_are_transient() -> None:
    def fail(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    with pytest.raises(TransientError):
        embedder(httpx.MockTransport(fail)).embed(["x"])


def test_wrong_dimension_response_is_rejected() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"data": [{"index": 0, "embedding": [1.0]}]}))
    with pytest.raises(TransientError, match="unexpected"):
        embedder(transport).embed(["x"])


def test_missing_key_is_a_config_error() -> None:
    with pytest.raises(ConfigError):
        OpenAIEmbedder("")
