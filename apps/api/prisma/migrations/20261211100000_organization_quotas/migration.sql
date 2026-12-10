-- Per-organization overrides of the default limits. NULL means "use the default"; 0 means "unlimited".
CREATE TABLE "organization_quotas" (
    "organization_id" UUID NOT NULL,
    "max_projects" INTEGER,
    "max_sources" INTEGER,
    "max_documents" INTEGER,
    "max_searches_per_month" INTEGER,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_quotas_pkey" PRIMARY KEY ("organization_id"),
    CONSTRAINT "organization_quotas_organization_id_fkey" FOREIGN KEY ("organization_id")
        REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "organization_quotas_non_negative" CHECK (
        COALESCE("max_projects", 0) >= 0 AND COALESCE("max_sources", 0) >= 0
        AND COALESCE("max_documents", 0) >= 0 AND COALESCE("max_searches_per_month", 0) >= 0
    )
);
