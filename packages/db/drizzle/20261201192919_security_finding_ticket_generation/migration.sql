-- metadata
ALTER TABLE "security_finding_tracking" ADD COLUMN IF NOT EXISTS "ticket_generation" integer NOT NULL DEFAULT 0;
