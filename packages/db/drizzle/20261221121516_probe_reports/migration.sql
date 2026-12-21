-- metadata
CREATE TABLE IF NOT EXISTS "probe_reports" (
	"org_id" text NOT NULL,
	"service" text NOT NULL,
	"environment" text NOT NULL,
	"instance" text NOT NULL,
	"revision" bigint NOT NULL,
	"targets" jsonb NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	CONSTRAINT "probe_reports_pkey" PRIMARY KEY ("org_id", "service", "environment", "instance")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "probe_reports_org_time_idx" ON "probe_reports" USING btree ("org_id", "reported_at");
