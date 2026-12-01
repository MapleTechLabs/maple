-- alert_incidents is hot. Its new indexes build under a SHARE lock (writers wait for the
-- build, readers do not); CONCURRENTLY cannot run in the migration transaction. The old
-- unique index is dropped last, so its ACCESS EXCLUSIVE lock is held only for the commit.
-- metadata
CREATE TABLE IF NOT EXISTS "alert_flow_run_steps" (
	"org_id" text NOT NULL,
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"port" text,
	"outcome" text NOT NULL,
	"detail" text,
	"output_json" jsonb,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "alert_flow_run_steps_run_id_node_id_pk" PRIMARY KEY ("run_id", "node_id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "alert_flow_runs" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"version" integer NOT NULL,
	"mode" text NOT NULL,
	"group_key" text NOT NULL,
	"trigger_rule_id" text NOT NULL,
	"trigger_node_id" text NOT NULL,
	"status" text NOT NULL,
	"tokens_json" jsonb NOT NULL,
	"context_json" jsonb NOT NULL,
	"incident_id" text,
	"investigation_id" text,
	"next_wake_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"attempt" integer NOT NULL DEFAULT 0,
	"failures" integer NOT NULL DEFAULT 0,
	"acted" boolean NOT NULL DEFAULT false,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "alert_flow_runs_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "alert_flow_versions" (
	"org_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"version" integer NOT NULL,
	"graph_json" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "alert_flow_versions_flow_id_version_pk" PRIMARY KEY ("flow_id", "version")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "alert_flows" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean NOT NULL DEFAULT true,
	"mode" text NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"graph_json" jsonb NOT NULL,
	"rule_ids_json" jsonb NOT NULL DEFAULT '[]',
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "alert_flows_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_incidents" ADD COLUMN IF NOT EXISTS "flow_id" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_incidents" ADD COLUMN IF NOT EXISTS "flow_run_id" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_rule_states" ADD COLUMN IF NOT EXISTS "signal_since" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_rule_states" ADD COLUMN IF NOT EXISTS "signal_severity" text;
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_run_steps_org_idx" ON "alert_flow_run_steps" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "alert_flow_runs_active_group_idx" ON "alert_flow_runs" USING btree ("flow_id", "group_key") WHERE "status" IN ('running', 'incident_open');
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_runs_due_idx" ON "alert_flow_runs" USING btree ("next_wake_at") WHERE "status" in ('running', 'incident_open');
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_runs_incident_idx" ON "alert_flow_runs" USING btree ("incident_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_runs_org_flow_idx" ON "alert_flow_runs" USING btree ("org_id", "flow_id", "started_at");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flow_versions_org_idx" ON "alert_flow_versions" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_flows_org_idx" ON "alert_flows" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "alert_incidents_flow_run_idx" ON "alert_incidents" USING btree ("flow_run_id") WHERE "flow_run_id" IS NOT NULL;
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_incidents_org_flow_idx" ON "alert_incidents" USING btree ("org_id", "flow_id") WHERE "flow_id" IS NOT NULL;
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "alert_incidents_rule_open_group_idx" ON "alert_incidents" USING btree ("org_id", "rule_id", "group_key") WHERE "status" = 'open' and "flow_id" is null;
--> statement-breakpoint
-- metadata
DROP INDEX IF EXISTS "alert_incidents_open_group_idx";
