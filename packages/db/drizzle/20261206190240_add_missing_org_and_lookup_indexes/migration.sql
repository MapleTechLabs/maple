-- metadata
CREATE INDEX IF NOT EXISTS "alert_incidents_org_flow_first_triggered_idx" ON "alert_incidents" USING btree ("org_id", "flow_id", "first_triggered_at");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "gcp_resources_org_idx" ON "gcp_resources" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "mcp_oauth_refresh_tokens_access_key_idx" ON "mcp_oauth_refresh_tokens" USING btree ("access_key_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "mcp_oauth_refresh_tokens_org_user_idx" ON "mcp_oauth_refresh_tokens" USING btree ("org_id", "user_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "pr_review_edits_org_idx" ON "pr_review_edits" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "scrape_target_checks_org_idx" ON "scrape_target_checks" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "security_audit_events_org_idx" ON "security_audit_events" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "security_audit_run_findings_org_idx" ON "security_audit_run_findings" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "security_audit_units_org_idx" ON "security_audit_units" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_cleanups_org_idx" ON "status_page_cleanups" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_components_org_idx" ON "status_page_components" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_incident_components_org_idx" ON "status_page_incident_components" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_incident_updates_org_idx" ON "status_page_incident_updates" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_incidents_org_idx" ON "status_page_incidents" USING btree ("org_id");
