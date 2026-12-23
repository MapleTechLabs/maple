-- metadata
ALTER TABLE "security_audit_org_reservations" ADD COLUMN IF NOT EXISTS "role" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "security_audit_org_reservations" ADD COLUMN IF NOT EXISTS "estimated_usd" double precision;
--> statement-breakpoint
-- metadata
ALTER TABLE "security_audit_runs" ADD COLUMN IF NOT EXISTS "reserved_usd" double precision NOT NULL DEFAULT 0;
