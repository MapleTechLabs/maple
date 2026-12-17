-- metadata
CREATE TABLE IF NOT EXISTS "smart_alerts_shadow_decisions" (
	"org_id" text NOT NULL,
	"minute" timestamp with time zone NOT NULL,
	"decision" text NOT NULL,
	"service" text NOT NULL,
	"reason" text NOT NULL,
	"version" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "smart_alerts_shadow_decisions_pk" PRIMARY KEY ("org_id", "minute", "decision", "service", "reason")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "smart_alerts_shadow_state" (
	"org_id" text NOT NULL,
	"processed_through" timestamp with time zone NOT NULL,
	"warmup_minutes" integer NOT NULL,
	"version" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	CONSTRAINT "smart_alerts_shadow_state_pkey" PRIMARY KEY ("org_id")
);
