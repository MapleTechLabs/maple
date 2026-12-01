-- metadata
ALTER TABLE "alert_rule_states" ADD COLUMN IF NOT EXISTS "signal_since" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_rule_states" ADD COLUMN IF NOT EXISTS "signal_severity" text;
