-- The internal dashboard collector's group role: `org_id` and `created_at` on the tables it counts
-- (`INTERNAL_STATS_TABLES`, packages/db/src/roles.ts), nothing else. The deploy grants it to the
-- collector's login (`IngestRoleMembership`). A table the collector starts counting gets its own
-- migration, not an edit here.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maple_internal_stats') THEN
		-- CREATEROLE is not inherited through membership: a login that is only a member of
		-- `postgres` (the hosted database's migration login) creates the role as `postgres`.
		IF NOT (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user)
			AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
			SET ROLE postgres;
		END IF;
		CREATE ROLE maple_internal_stats NOLOGIN;
		RESET ROLE;
	END IF;
END $$;
--> statement-breakpoint
GRANT SELECT (org_id, created_at) ON TABLE
	dashboards,
	alert_rules,
	investigations,
	pr_reviews,
	mcp_oauth_refresh_tokens,
	api_keys,
	uptime_monitors,
	status_pages,
	issue_escalations,
	security_audit_targets,
	scrape_targets,
	mobile_devices,
	chat_workspaces,
	dashboard_shares,
	org_ingest_rules,
	org_ingest_sampling_policies,
	org_clickhouse_settings,
	error_issue_pull_requests,
	slos,
	oncall_schedules,
	escalation_chains,
	alert_flows,
	cost_sources
TO maple_internal_stats;
