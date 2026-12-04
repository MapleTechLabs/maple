-- Its own migration, so its own transaction: the previous one added the flow columns and
-- committed, and this one takes no ACCESS EXCLUSIVE lock until the very end. The indexes
-- build under a SHARE lock (writers wait, readers do not); CONCURRENTLY cannot run inside a
-- migration transaction. The old unique index is dropped last, held only for the commit.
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
