-- metadata
CREATE TABLE IF NOT EXISTS "smart_alerts_settings" (
	"org_id" text NOT NULL,
	"page_destination_ids_json" jsonb NOT NULL,
	"warning_destination_ids_json" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "smart_alerts_settings_pkey" PRIMARY KEY ("org_id")
);
--> statement-breakpoint
-- metadata
ALTER TABLE "smart_alerts_shadow_decisions" ADD COLUMN IF NOT EXISTS "notified_at" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "smart_alerts_shadow_decisions" ADD COLUMN IF NOT EXISTS "notify_claimed_at" timestamp with time zone;
