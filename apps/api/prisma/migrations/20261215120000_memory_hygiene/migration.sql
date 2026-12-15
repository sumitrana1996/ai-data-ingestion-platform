-- Memory hygiene: remembers which suggested pairs a person chose to keep as they are.
CREATE TABLE "memory_hygiene_dismissals" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "pair_key" TEXT NOT NULL,
    "dismissed_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_hygiene_dismissals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "memory_hygiene_dismissals_project_id_pair_key_key" ON "memory_hygiene_dismissals"("project_id", "pair_key");
