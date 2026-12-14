-- Memory phases 2 to 6: supersede history, document links, agent registry, access log, briefs and backups.
ALTER TYPE "memory_status" ADD VALUE IF NOT EXISTS 'SUPERSEDED';

ALTER TABLE "memories" ADD COLUMN "supersedes_id" UUID;
CREATE UNIQUE INDEX "memories_supersedes_id_key" ON "memories"("supersedes_id");
ALTER TABLE "memories" ADD CONSTRAINT "memories_supersedes_id_fkey" FOREIGN KEY ("supersedes_id") REFERENCES "memories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "memory_links" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "memory_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "memory_links_memory_id_document_id_key" ON "memory_links"("memory_id", "document_id");
CREATE INDEX "memory_links_document_id_idx" ON "memory_links"("document_id");
CREATE INDEX "memory_links_organization_id_project_id_idx" ON "memory_links"("organization_id", "project_id");
ALTER TABLE "memory_links" ADD CONSTRAINT "memory_links_memory_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "memory_links" ADD CONSTRAINT "memory_links_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "agents" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "api_key_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "machine" TEXT,
    "last_seen_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agents_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "agents_api_key_id_key" ON "agents"("api_key_id");
CREATE INDEX "agents_organization_id_project_id_idx" ON "agents"("organization_id", "project_id");
ALTER TABLE "agents" ADD CONSTRAINT "agents_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "memory_access_log" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "api_key_id" UUID NOT NULL,
    "agent_name" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "query" TEXT,
    "result_count" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_access_log_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "memory_access_log_organization_id_project_id_created_at_idx" ON "memory_access_log"("organization_id", "project_id", "created_at");
CREATE INDEX "memory_access_log_created_at_idx" ON "memory_access_log"("created_at");

CREATE TABLE "memory_briefs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "for_date" DATE NOT NULL,
    "body" TEXT NOT NULL,
    "fact_count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_briefs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "memory_briefs_project_id_for_date_key" ON "memory_briefs"("project_id", "for_date");

CREATE TABLE "memory_backups" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "object_key" TEXT NOT NULL,
    "fact_count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_backups_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "memory_backups_project_id_created_at_idx" ON "memory_backups"("project_id", "created_at");
