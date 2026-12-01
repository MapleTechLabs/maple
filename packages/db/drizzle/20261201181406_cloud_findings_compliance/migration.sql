-- metadata
ALTER TABLE "cloud_security_findings" ADD COLUMN IF NOT EXISTS "security_control_id" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "cloud_security_findings" ADD COLUMN IF NOT EXISTS "related_requirements" text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
-- metadata
ALTER TABLE "cloud_security_findings" ADD COLUMN IF NOT EXISTS "compliance_status" text;
