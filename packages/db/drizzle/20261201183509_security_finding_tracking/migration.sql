-- metadata
CREATE TABLE IF NOT EXISTS "security_finding_policies" (
	"org_id" text NOT NULL,
	"critical_days" integer NOT NULL,
	"high_days" integer NOT NULL,
	"medium_days" integer NOT NULL,
	"low_days" integer NOT NULL,
	"overdue_destination_ids" jsonb NOT NULL DEFAULT '[]',
	"linear_team_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text,
	CONSTRAINT "security_finding_policies_pkey" PRIMARY KEY ("org_id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "security_finding_tracking" (
	"org_id" text NOT NULL,
	"source" text NOT NULL,
	"finding_key" text NOT NULL,
	"owner_actor_id" text,
	"due_at" timestamp with time zone,
	"overdue_notified_due_at" timestamp with time zone,
	"ticket_provider" text,
	"ticket_external_id" text,
	"ticket_identifier" text,
	"ticket_url" text,
	"ticket_state" text,
	"ticket_state_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text,
	CONSTRAINT "security_finding_tracking_pkey" PRIMARY KEY ("org_id", "source", "finding_key")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "security_finding_tracking_org_owner_idx" ON "security_finding_tracking" USING btree ("org_id", "owner_actor_id");
