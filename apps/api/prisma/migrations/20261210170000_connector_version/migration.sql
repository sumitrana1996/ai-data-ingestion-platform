ALTER TABLE "data_sources" ADD COLUMN "connector_version" TEXT NOT NULL DEFAULT '1.0.0';
ALTER TABLE "ingestion_jobs" ADD COLUMN "connector_version" TEXT;
