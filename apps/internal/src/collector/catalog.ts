/**
 * Where each catalog feature is measured. Typed `Record<FeatureKey, Binding>`, so a FEATURES entry
 * without a binding is a compile error. Conditions are ClickHouse SQL over the source's columns.
 */
import type { OrgFeatureUsageFeature } from "@maple/domain/tinybird/datasources"
import { Array as Arr, String as Str } from "effect"
import type { FeatureKey } from "../model.ts"

export type Binding =
	/** A `countIf` condition over `service_usage` (hourly rows per org and service). */
	| { readonly kind: "service_usage"; readonly when: string }
	/**
	 * One `Feature` of `org_feature_usage_daily`: rows written per org and day into the datasource
	 * behind it, counted by its materialized view (`packages/domain/src/tinybird/materializations.ts`).
	 */
	| { readonly kind: "feature_usage"; readonly feature: OrgFeatureUsageFeature }
	/** A `countIf` condition over `alert_checks`. */
	| { readonly kind: "alert_checks"; readonly when: string }
	/** The first path segment of an app.maple.dev navigation. */
	| { readonly kind: "page"; readonly segment: string }
	/** A write route on maple-api; the tenant org comes from another span of the same trace. */
	| { readonly kind: "api"; readonly matches: (method: string, route: string) => boolean }
	/** A condition over Maple's own maple-ai and maple-chat spans. */
	| { readonly kind: "ai"; readonly when: string }
	/** Rows created in a Postgres table with `org_id` and `created_at`. */
	| { readonly kind: "postgres"; readonly table: string }

const usage = (when: string): Binding => ({ kind: "service_usage", when })
const featureUsage = (feature: OrgFeatureUsageFeature): Binding => ({ kind: "feature_usage", feature })
const alert = (when: string): Binding => ({ kind: "alert_checks", when })
const page = (segment: string): Binding => ({ kind: "page", segment })
const pg = (name: string): Binding => ({ kind: "postgres", table: name })

const writes =
	(routes: ReadonlyArray<readonly [method: string, route: string]>) =>
	(method: string, route: string): boolean =>
		Arr.some(routes, ([m, r]) => m === method && r === route)

const isIntegrationConnect = (method: string, route: string): boolean =>
	method === "POST" &&
	((Str.startsWith("/internal/integrations/")(route) &&
		(Str.endsWith("/start")(route) || Str.endsWith("/connect")(route))) ||
		(Str.startsWith("/v2/integrations/")(route) && Str.endsWith("/connect")(route)))

const MCP_CALL = "ServiceName = 'maple-ai' AND SpanKind = 'Server' AND startsWith(SpanName, 'tools/call ')"

export const BINDINGS = {
	traces: usage("TraceCount > 0"),
	logs: usage("LogCount > 0"),
	metrics: usage("SumMetricCount + GaugeMetricCount + HistogramMetricCount + ExpHistogramMetricCount > 0"),
	profiling: usage("ProfileRowCount > 0"),
	// What each one counts (ai_trace_index where IsLlmCall, cost and Search Console imports by
	// IngestedAt, ...) is in its view in packages/domain/src/tinybird/materializations.ts.
	session_replay: featureUsage("session_replay"),
	product_analytics: featureUsage("product_analytics"),
	person_properties: featureUsage("person_properties"),
	llm_observability: featureUsage("llm_observability"),
	llm_evals: featureUsage("llm_evals"),
	ci_visibility: featureUsage("ci_visibility"),
	cost_data: featureUsage("cost_data"),
	search_console: featureUsage("search_console"),
	aws_metrics: featureUsage("aws_metrics"),
	infra_metrics: featureUsage("infra_metrics"),
	end_user_activity: featureUsage("end_user_activity"),

	smart_alerts: alert("SignalType = 'anomaly'"),
	custom_alert_rules: alert("SignalType NOT IN ('anomaly', 'uptime')"),
	uptime_checks: alert("SignalType = 'uptime'"),
	slos: alert("SignalType = 'slo_burn_rate'"),

	mcp: { kind: "ai", when: MCP_CALL },
	mcp_run_sql: { kind: "ai", when: `${MCP_CALL} AND SpanName = 'tools/call run_sql'` },
	ai_chat: { kind: "ai", when: "ServiceName = 'maple-chat' AND SpanName = 'chat.turn'" },

	page_services: page("services"),
	page_traces: page("traces"),
	page_logs: page("logs"),
	page_metrics: page("metrics"),
	page_errors: page("errors"),
	page_dashboards: page("dashboards"),
	page_alerts: page("alerts"),
	page_infra: page("infra"),
	page_service_map: page("service-map"),
	page_analytics: page("analytics"),
	page_users: page("users"),
	page_replays: page("replays"),
	page_product_analytics: page("product-analytics"),
	page_agent_sessions: page("agent-sessions"),
	page_code_review: page("code-review"),
	page_status_pages: page("status-pages"),
	page_security: page("security"),
	page_cost: page("cost"),
	page_sources: page("sources"),
	page_integrations: page("integrations"),
	page_investigations: page("investigations"),
	page_anomalies: page("anomalies"),
	page_recommendations: page("recommendations"),
	page_mcp_servers: page("mcp-servers"),

	api_dashboard_writes: {
		kind: "api",
		matches: writes([
			["POST", "/v2/dashboards"],
			["PATCH", "/v2/dashboards/:id"],
			["POST", "/v2/dashboards/templates/:template_id/instantiate"],
		]),
	},
	api_alert_rule_writes: {
		kind: "api",
		matches: writes([
			["POST", "/v2/alerts/rules"],
			["PATCH", "/v2/alerts/rules/:id"],
		]),
	},
	api_status_page_writes: {
		kind: "api",
		matches: writes([
			["POST", "/v2/status_pages"],
			["PATCH", "/v2/status_pages/:id"],
			["POST", "/v2/status_pages/:id/publish"],
		]),
	},
	api_ios_app: { kind: "api", matches: writes([["PUT", "/v2/device_credentials/:installation_id"]]) },
	api_cli_login: { kind: "api", matches: writes([["POST", "/api/auth/cli/device/:userCode/approve"]]) },
	api_integration_connects: { kind: "api", matches: isIntegrationConnect },

	pg_dashboards: pg("dashboards"),
	pg_alert_rules: pg("alert_rules"),
	pg_investigations: pg("investigations"),
	pg_pr_reviews: pg("pr_reviews"),
	pg_mcp_clients: pg("mcp_oauth_refresh_tokens"),
	pg_api_keys: pg("api_keys"),
	pg_uptime_monitors: pg("uptime_monitors"),
	pg_status_pages: pg("status_pages"),
	pg_escalations: pg("issue_escalations"),
	pg_security_audit: pg("security_audit_targets"),
	pg_scrape_targets: pg("scrape_targets"),
	pg_mobile_devices: pg("mobile_devices"),
	pg_chat_bot: pg("chat_workspaces"),
	pg_dashboard_shares: pg("dashboard_shares"),
	pg_ingest_rules: pg("org_ingest_rules"),
	pg_sampling: pg("org_ingest_sampling_policies"),
	pg_byo_clickhouse: pg("org_clickhouse_settings"),
	pg_error_prs: pg("error_issue_pull_requests"),
	pg_slos: pg("slos"),
	pg_oncall: pg("oncall_schedules"),
	pg_escalation_chains: pg("escalation_chains"),
	pg_alert_flows: pg("alert_flows"),
	pg_cost_sources: pg("cost_sources"),
} satisfies Record<FeatureKey, Binding>

/** The hidden active-orgs denominator: any `service_usage` row. */
export const ANY_DATA_BINDING = { kind: "service_usage", when: "1" } as const satisfies Binding
