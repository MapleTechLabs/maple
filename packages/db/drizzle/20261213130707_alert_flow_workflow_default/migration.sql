-- A token-based run has no activity journal. Replaying it could repeat a notification.
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM alert_flow_runs
		WHERE engine_version < 2 AND status IN ('running', 'incident_open')
	) THEN
		RAISE EXCEPTION 'Finish active token-based alert flows before upgrading';
	END IF;
END $$;--> statement-breakpoint
-- metadata
ALTER TABLE "alert_flow_runs" ALTER COLUMN "engine_version" SET DEFAULT 2;
