"""Index writer against real Postgres: versions, de-duplication, deletes, tenant columns."""

from __future__ import annotations

import pytest

from ingest_worker.chunking import Block, chunk_blocks
from ingest_worker.embeddings import FakeEmbedder
from ingest_worker.indexer import Indexer, Scope, vector_literal

from ..conftest import Factory

EMBEDDER = FakeEmbedder(16)


@pytest.fixture
def scope(db: Factory) -> Scope:
    ids = db.pipeline()
    return Scope(ids["org"], ids["project"], ids["source"])


def index(db: Factory, scope: Scope, text: str, *, key: str = "docs/a.txt", content_hash: str | None = None) -> str:
    chunks = chunk_blocks([Block(text)])
    return Indexer(db.conn).index_document(
        scope,
        key,
        title=key,
        mime_type="text/plain",
        content_hash=content_hash or f"hash-of-{text}",
        source_version={"etag": "abc"},
        chunks=chunks,
        vectors=EMBEDDER.embed([c.text for c in chunks]),
        model_id=EMBEDDER.model_id,
    )


def count(db: Factory, table: str, scope: Scope) -> int:
    row = db.conn.execute(
        f"SELECT count(*) FROM {table} WHERE organization_id = %s", (scope.organization_id,)
    ).fetchone()
    assert row is not None
    return int(row[0])


def test_new_document_creates_one_version_with_chunks_and_embeddings(db: Factory, scope: Scope) -> None:
    assert index(db, scope, "Refunds are accepted within 30 days.") == "created"
    assert count(db, "documents", scope) == 1
    assert count(db, "document_versions", scope) == 1
    assert count(db, "chunks", scope) == 1
    assert count(db, "embeddings", scope) == 1
    ref = Indexer(db.conn).find_document(scope, "docs/a.txt")
    assert ref is not None and ref.status == "ACTIVE" and ref.active_version_id is not None


def test_every_row_carries_the_tenant_columns(db: Factory, scope: Scope) -> None:
    index(db, scope, "hello")
    for table in ("chunks", "embeddings"):
        row = db.conn.execute(f"SELECT organization_id::text, project_id::text FROM {table}").fetchone()
        assert row == (scope.organization_id, scope.project_id)


def test_resyncing_unchanged_content_writes_nothing(db: Factory, scope: Scope) -> None:
    index(db, scope, "same text")
    assert index(db, scope, "same text") == "unchanged"
    assert index(db, scope, "same text") == "unchanged"
    assert (count(db, "document_versions", scope), count(db, "chunks", scope)) == (1, 1)


def test_changed_content_makes_a_new_version_and_drops_the_old_chunks(db: Factory, scope: Scope) -> None:
    index(db, scope, "old policy text")
    assert index(db, scope, "new policy text") == "updated"
    assert count(db, "document_versions", scope) == 2  # history is kept
    texts = [r[0] for r in db.conn.execute("SELECT content FROM chunks").fetchall()]
    assert texts == ["new policy text"]  # only the active version is searchable
    assert count(db, "embeddings", scope) == 1
    row = db.conn.execute("SELECT max(version_no) FROM document_versions").fetchone()
    assert row == (2,)


def test_same_content_with_a_new_embedding_model_is_reindexed(db: Factory, scope: Scope) -> None:
    index(db, scope, "same words")
    chunks = chunk_blocks([Block("same words")])
    result = Indexer(db.conn).index_document(
        scope,
        "docs/a.txt",
        title=None,
        mime_type=None,
        content_hash="hash-of-same words",
        source_version={},
        chunks=chunks,
        vectors=[[0.1] * 8],
        model_id="other/model",
    )
    assert result == "updated"
    assert db.conn.execute("SELECT DISTINCT model_id FROM embeddings").fetchall() == [("other/model",)]


def test_deleting_removes_the_document_from_retrieval(db: Factory, scope: Scope) -> None:
    index(db, scope, "to be deleted")
    indexer = Indexer(db.conn)
    assert indexer.delete_document(scope, "docs/a.txt") is True
    assert count(db, "chunks", scope) == 0 and count(db, "embeddings", scope) == 0
    ref = indexer.find_document(scope, "docs/a.txt")
    assert ref is not None and ref.status == "DELETED" and ref.active_version_id is None
    assert indexer.active_external_ids(scope) == set()
    assert indexer.delete_document(scope, "docs/never-existed.txt") is False


def test_a_deleted_file_that_comes_back_is_indexed_again(db: Factory, scope: Scope) -> None:
    index(db, scope, "back again")
    Indexer(db.conn).delete_document(scope, "docs/a.txt")
    assert index(db, scope, "back again") == "created"
    assert count(db, "chunks", scope) == 1
    assert Indexer(db.conn).active_external_ids(scope) == {"docs/a.txt"}


def test_a_failed_write_leaves_the_previous_version_searchable(db: Factory, scope: Scope) -> None:
    index(db, scope, "good version")
    chunks = chunk_blocks([Block("bad version")])
    with pytest.raises(ValueError, match="same length"):
        Indexer(db.conn).index_document(
            scope,
            "docs/a.txt",
            title=None,
            mime_type=None,
            content_hash="x",
            source_version={},
            chunks=chunks,
            vectors=[],
            model_id="m",
        )
    assert [r[0] for r in db.conn.execute("SELECT content FROM chunks").fetchall()] == ["good version"]


def test_same_key_in_different_sources_is_a_different_document(db: Factory, scope: Scope) -> None:
    other = db.pipeline()
    other_scope = Scope(other["org"], other["project"], other["source"])
    index(db, scope, "tenant one")
    index(db, other_scope, "tenant two")
    assert count(db, "documents", scope) == 1 and count(db, "documents", other_scope) == 1
    ref = Indexer(db.conn).find_document(scope, "docs/a.txt")
    other_ref = Indexer(db.conn).find_document(other_scope, "docs/a.txt")
    assert ref is not None and other_ref is not None and ref.id != other_ref.id


def test_lookup_cannot_cross_organizations(db: Factory, scope: Scope) -> None:
    index(db, scope, "private")
    other = db.pipeline()
    wrong = Scope(other["org"], scope.project_id, scope.source_id)  # right source, wrong organization
    assert Indexer(db.conn).find_document(wrong, "docs/a.txt") is None
    assert Indexer(db.conn).delete_document(wrong, "docs/a.txt") is False
    assert count(db, "chunks", scope) == 1


def test_vector_literal_format() -> None:
    assert vector_literal([0.5, 1.0, -0.25]) == "[0.5,1,-0.25]"
