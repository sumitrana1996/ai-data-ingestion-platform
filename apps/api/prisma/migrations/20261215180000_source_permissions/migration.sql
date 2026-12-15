-- Per-source access control. Existing sources stay visible to the whole project (PROJECT).
CREATE TYPE "source_visibility" AS ENUM ('PROJECT', 'RESTRICTED');

ALTER TABLE "data_sources" ADD COLUMN "visibility" "source_visibility" NOT NULL DEFAULT 'PROJECT';

CREATE TABLE "source_members" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "source_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "source_members_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "source_members_source_id_user_id_key" ON "source_members"("source_id", "user_id");
CREATE INDEX "source_members_user_id_idx" ON "source_members"("user_id");
CREATE INDEX "source_members_organization_id_idx" ON "source_members"("organization_id");

ALTER TABLE "source_members" ADD CONSTRAINT "source_members_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "data_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "source_members" ADD CONSTRAINT "source_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
