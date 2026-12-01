-- Alert flows can page two chains on one incident: one live run per (incident, chain). Rule
-- tiers still supersede their chain in code. The new index builds before the old one drops.
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "alert_escalation_runs_live_incident_chain_idx" ON "alert_escalation_runs" USING btree ("incident_id", "chain_id") WHERE "status" IN ('active', 'acknowledged');
--> statement-breakpoint
-- metadata
DROP INDEX IF EXISTS "alert_escalation_runs_live_incident_idx";
