-- metadata
ALTER TABLE "smart_alerts_shadow_decisions" ADD COLUMN IF NOT EXISTS "evidence_json" jsonb;
