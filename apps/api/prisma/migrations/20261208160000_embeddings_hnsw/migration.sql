-- Hand-written: Prisma cannot express expression or partial vector indexes.
--
-- Approximate nearest-neighbour index for the default embedding model. The column itself has no
-- fixed size (so models can be swapped), so the index casts to vector(1536) and only covers rows
-- of that model. Other models still work, with an exact scan, until they get their own index.
-- The search query in src/search/search.service.ts must use the same expression and predicate.
CREATE INDEX "embeddings_hnsw_openai_3_small_1536" ON "embeddings"
  USING hnsw (("embedding"::vector(1536)) vector_cosine_ops)
  WHERE "model_id" = 'openai/text-embedding-3-small' AND "dimensions" = 1536;
