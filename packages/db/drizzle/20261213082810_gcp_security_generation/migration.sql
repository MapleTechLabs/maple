-- metadata
ALTER TABLE "gcp_connectors" ADD COLUMN IF NOT EXISTS "security_generation" integer NOT NULL DEFAULT 0;
