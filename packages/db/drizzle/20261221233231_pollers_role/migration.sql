-- The pollers Worker's group role: exactly the tables and privileges its code uses
-- (`POLLERS_GRANTS`, packages/db/src/roles.ts). The deploy grants it to the pollers' login
-- (`DbRoleMembership`) where `MAPLE_POLLERS_DB_SCOPED_ROLE` is on; until then nothing uses it.
-- A table the pollers start using gets its own migration, not an edit here.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maple_pollers') THEN
		-- CREATEROLE is not inherited through membership: a login that is only a member of
		-- `postgres` (the hosted database's migration login) creates the role as `postgres`.
		IF NOT (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user)
			AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
			SET ROLE postgres;
		END IF;
		CREATE ROLE maple_pollers NOLOGIN;
		RESET ROLE;
	END IF;
END $$;
--> statement-breakpoint
GRANT SELECT ON TABLE
	alert_delivery_events,
	alert_rules,
	dashboards,
	error_notification_deliveries,
	gcp_cost_exports,
	org_billing_links
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE
	ad_click_erasures,
	error_issue_events,
	planetscale_events,
	planetscale_issue_receipts,
	security_audit_events,
	security_audit_targets
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, UPDATE ON TABLE
	alert_destinations,
	chat_workspaces,
	cli_device_authorizations,
	cloudflare_logpush_connectors,
	dashboard_shares,
	external_data_sources,
	fleet_connections,
	openrouter_cost_connections,
	org_clickhouse_settings,
	org_openrouter_keys,
	planetscale_connections,
	pr_reviews,
	uptime_monitors
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE
	ad_conversions,
	alert_delivery_sends,
	dependency_scan_matches,
	oauth_auth_states,
	security_audit_run_findings,
	security_audit_units
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE
	actors,
	ai_evaluation_runs,
	alert_linear_issues,
	cloudflare_analytics_state,
	cloudflare_feature_settings,
	cloudflare_hyperdrive_configs,
	cloudflare_zone_settings,
	dependency_findings,
	dependency_scans,
	digest_subscriptions,
	error_issues,
	linear_feature_settings,
	org_ingest_keys,
	org_onboarding_state,
	org_retention_policies,
	planetscale_databases,
	planetscale_poll_state,
	pr_review_settings,
	security_audit_org_reservations,
	security_audit_org_settings,
	security_audit_runs,
	security_finding_policies,
	security_finding_tracking,
	supabase_project_insights
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, UPDATE, DELETE ON TABLE
	search_console_sites
TO maple_pollers;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
	aws_connections,
	cloud_security_findings,
	cloud_security_service_states,
	cost_connections,
	cost_sources,
	device_policy_findings,
	device_vulnerability_findings,
	gcp_connectors,
	gcp_resources,
	oauth_connections,
	railway_connections,
	railway_environments,
	scrape_targets,
	security_audit_findings,
	sources,
	supabase_connections,
	supabase_projects,
	vcs_commits,
	vcs_installations,
	vcs_repositories,
	vcs_repository_branches,
	vcs_repository_pr_activity,
	vercel_connections,
	vercel_deployments,
	vercel_projects
TO maple_pollers;
