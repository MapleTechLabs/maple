-- metadata
ALTER TABLE "alert_rule_states" ADD COLUMN IF NOT EXISTS "last_reported_at" timestamp with time zone;
