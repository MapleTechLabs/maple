-- metadata
CREATE TABLE IF NOT EXISTS "alert_flow_activities" (
	"org_id" text NOT NULL,
	"run_id" text NOT NULL,
	"name" text NOT NULL,
	"attempt" integer NOT NULL,
	"exit_json" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "alert_flow_activities_pk" PRIMARY KEY ("run_id", "name", "attempt")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "alert_flow_deferreds" (
	"org_id" text NOT NULL,
	"run_id" text NOT NULL,
	"name" text NOT NULL,
	"node_id" text,
	"exit_json" jsonb,
	"deliver_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "alert_flow_deferreds_pk" PRIMARY KEY ("run_id", "name")
);
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_flow_runs" ADD COLUMN IF NOT EXISTS "engine_version" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_activities_org_idx" ON "alert_flow_activities" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_deferreds_org_idx" ON "alert_flow_deferreds" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_runs_investigation_idx" ON "alert_flow_runs" USING btree ("org_id", "investigation_id") WHERE "investigation_id" is not null and "status" in ('running', 'incident_open');
