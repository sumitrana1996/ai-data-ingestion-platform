-- Agent memory bank: short durable facts per project. Hand-edited after generation for the parts Prisma cannot express.
CREATE TYPE "memory_status" AS ENUM ('ACTIVE', 'DELETED');

CREATE TABLE "memories" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "context" TEXT NOT NULL,
    "tags" TEXT[],
    "content_hash" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "status" "memory_status" NOT NULL DEFAULT 'ACTIVE',
    "embedding_model" TEXT,
    "embedding_dimensions" INTEGER,
    "embedding" vector,
    "content_tsv" tsvector GENERATED ALWAYS AS (to_tsvector('english', "content" || ' ' || "context")) STORED,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "memories_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "memories_organization_id_project_id_status_created_at_idx" ON "memories"("organization_id", "project_id", "status", "created_at");
CREATE INDEX "memories_content_tsv_idx" ON "memories" USING GIN ("content_tsv");
CREATE INDEX "memories_tags_idx" ON "memories" USING GIN ("tags");
-- One active copy of a fact per project. Deleted facts can be saved again.
CREATE UNIQUE INDEX "memories_project_hash_active_key" ON "memories"("project_id", "content_hash") WHERE "status" = 'ACTIVE';
