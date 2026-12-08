"""Writes documents, versions, chunks and embeddings, and removes them again.

Rules this module enforces:
- A document is identified by (source_id, external_id). Re-syncing unchanged
  content writes nothing, so retries and replays never create duplicates.
- Changed content creates a new immutable version. Search only sees the active
  version, and the previous version's chunks are removed in the same transaction
  that activates the new one, so a reader never sees both or neither.
- Every row carries organization_id and project_id.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from psycopg import Connection

from .chunking import Chunk


@dataclass(frozen=True)
class DocumentRef:
    id: str
    active_version_id: str | None
    active_content_hash: str | None
    status: str


@dataclass(frozen=True)
class Scope:
    """The tenant and source a job is working in. Taken from the claimed job, never from file content."""

    organization_id: str
    project_id: str
    source_id: str


def vector_literal(vector: Sequence[float]) -> str:
    return "[" + ",".join(f"{v:.8g}" for v in vector) + "]"


class Indexer:
    def __init__(self, conn: Connection[Any]) -> None:
        self.conn = conn

    def find_document(self, scope: Scope, external_id: str) -> DocumentRef | None:
        row = self.conn.execute(
            """
            SELECT d.id, d.active_version_id, v.content_hash, d.status::text
            FROM documents d LEFT JOIN document_versions v ON v.id = d.active_version_id
            WHERE d.source_id = %s AND d.organization_id = %s AND d.external_id = %s
            """,
            (scope.source_id, scope.organization_id, external_id),
        ).fetchone()
        if row is None:
            return None
        return DocumentRef(str(row[0]), str(row[1]) if row[1] else None, row[2], row[3])

    def index_document(
        self,
        scope: Scope,
        external_id: str,
        *,
        title: str | None,
        mime_type: str | None,
        content_hash: str,
        source_version: dict[str, Any],
        chunks: Sequence[Chunk],
        vectors: Sequence[Sequence[float]],
        model_id: str,
        artifact_uri: str | None = None,
    ) -> str:
        """Indexes one document. Returns "created", "updated" or "unchanged"."""
        if len(chunks) != len(vectors):
            raise ValueError("chunks and vectors must have the same length")
        with self.conn.transaction():
            row = self.conn.execute(
                """
                INSERT INTO documents (id, organization_id, project_id, source_id, external_id, title, mime_type,
                                       status, updated_at)
                VALUES (gen_random_uuid(), %(org)s, %(project)s, %(source)s, %(ext)s, %(title)s, %(mime)s,
                        'ACTIVE', now())
                ON CONFLICT (source_id, external_id) DO UPDATE
                    SET title = EXCLUDED.title, mime_type = EXCLUDED.mime_type, status = 'ACTIVE', updated_at = now()
                RETURNING id, active_version_id, (xmax = 0) AS inserted
                """,
                {
                    "org": scope.organization_id,
                    "project": scope.project_id,
                    "source": scope.source_id,
                    "ext": external_id,
                    "title": title,
                    "mime": mime_type,
                },
            ).fetchone()
            assert row is not None
            doc_id, previous_version_id, inserted = str(row[0]), row[1], bool(row[2])

            if previous_version_id is not None:
                # Unchanged means the same content embedded with the same model. A new model
                # re-indexes identical content, so vectors from two models never mix.
                same = self.conn.execute(
                    """
                    SELECT v.content_hash = %s AND EXISTS (
                        SELECT 1 FROM chunks c JOIN embeddings e ON e.chunk_id = c.id
                        WHERE c.document_version_id = v.id AND e.model_id = %s)
                    FROM document_versions v WHERE v.id = %s
                    """,
                    (content_hash, model_id, previous_version_id),
                ).fetchone()
                if same and same[0]:
                    return "unchanged"

            version_no = self.conn.execute(
                "SELECT COALESCE(MAX(version_no), 0) + 1 FROM document_versions WHERE document_id = %s", (doc_id,)
            ).fetchone()
            assert version_no is not None
            version = self.conn.execute(
                """
                INSERT INTO document_versions (id, organization_id, document_id, version_no, content_hash,
                                               source_version, artifact_uri)
                VALUES (gen_random_uuid(), %s, %s, %s, %s, %s::jsonb, %s) RETURNING id
                """,
                (scope.organization_id, doc_id, version_no[0], content_hash, json.dumps(source_version), artifact_uri),
            ).fetchone()
            assert version is not None
            version_id = str(version[0])

            self._insert_chunks(scope, version_id, chunks, vectors, model_id)

            self.conn.execute(
                "UPDATE documents SET active_version_id = %s, updated_at = now() WHERE id = %s", (version_id, doc_id)
            )
            # The old version's chunks leave retrieval in the same transaction.
            self.conn.execute(
                "DELETE FROM chunks WHERE organization_id = %s AND document_version_id IN"
                " (SELECT id FROM document_versions WHERE document_id = %s AND id <> %s)",
                (scope.organization_id, doc_id, version_id),
            )
        return "created" if inserted or previous_version_id is None else "updated"

    def _insert_chunks(
        self,
        scope: Scope,
        version_id: str,
        chunks: Sequence[Chunk],
        vectors: Sequence[Sequence[float]],
        model_id: str,
    ) -> None:
        with self.conn.cursor() as cur:
            for chunk, vector in zip(chunks, vectors, strict=True):
                cur.execute(
                    """
                    INSERT INTO chunks (id, organization_id, project_id, document_version_id, ordinal, content,
                                        metadata)
                    VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s::jsonb) RETURNING id
                    """,
                    (
                        scope.organization_id,
                        scope.project_id,
                        version_id,
                        chunk.ordinal,
                        chunk.text,
                        json.dumps({**chunk.metadata, "content_hash": chunk.content_hash}),
                    ),
                )
                chunk_id = cur.fetchone()
                assert chunk_id is not None
                cur.execute(
                    """
                    INSERT INTO embeddings (id, organization_id, project_id, chunk_id, model_id, dimensions, embedding)
                    VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s::vector)
                    """,
                    (
                        scope.organization_id,
                        scope.project_id,
                        chunk_id[0],
                        model_id,
                        len(vector),
                        vector_literal(vector),
                    ),
                )

    def delete_document(self, scope: Scope, external_id: str) -> bool:
        """Removes a document from retrieval (its source item was deleted). Returns False if unknown."""
        with self.conn.transaction():
            row = self.conn.execute(
                "UPDATE documents SET status = 'DELETED', active_version_id = NULL, updated_at = now()"
                " WHERE source_id = %s AND organization_id = %s AND external_id = %s RETURNING id",
                (scope.source_id, scope.organization_id, external_id),
            ).fetchone()
            if row is None:
                return False
            self.conn.execute(
                "DELETE FROM chunks WHERE organization_id = %s AND document_version_id IN"
                " (SELECT id FROM document_versions WHERE document_id = %s)",
                (scope.organization_id, row[0]),
            )
        return True

    def known_versions(self, scope: Scope) -> dict[str, dict[str, Any]]:
        """Source version info (ETag, size, model) of each searchable document, to skip unchanged files."""
        rows = self.conn.execute(
            """
            SELECT d.external_id, v.source_version
            FROM documents d JOIN document_versions v ON v.id = d.active_version_id
            WHERE d.source_id = %s AND d.organization_id = %s AND d.status = 'ACTIVE'
            """,
            (scope.source_id, scope.organization_id),
        ).fetchall()
        return {r[0]: r[1] or {} for r in rows}

    def active_external_ids(self, scope: Scope) -> set[str]:
        """External IDs of documents currently searchable in this source, for delete detection."""
        rows = self.conn.execute(
            "SELECT external_id FROM documents WHERE source_id = %s AND organization_id = %s AND status = 'ACTIVE'",
            (scope.source_id, scope.organization_id),
        ).fetchall()
        return {r[0] for r in rows}
