/**
 * The contract between the collector (writes D1), the store (reads D1) and the page (renders the
 * read model). Every measured signal is one catalog entry; the collector's query table is typed
 * `Record<FeatureKey, ...>` so a new entry without a query is a type error.
 */
import { Number as Num, Option } from "effect"

export type FeatureArea = "data" | "alerting" | "ai" | "dashboard" | "integrations" | "platform"

/** Where a signal is measured. */
export type FeatureSource =
	/** Rows in a per-org Tinybird datasource (customer data). */
	| "warehouse"
	/** Navigation events on app.maple.dev (Maple's own product events). */
	| "page"
	/** Write calls to Maple's API, from Maple's own traces. */
	| "api"
	/** MCP tool calls and AI chat turns, from Maple's own traces. */
	| "ai"
	/** Rows created in a Postgres table ("set up"), plus the ever count. */
	| "postgres"

export interface FeatureDef {
	readonly key: string
	readonly label: string
	readonly area: FeatureArea
	readonly source: FeatureSource
	/** One line on what counts as "used", shown on the page. */
	readonly measures: string
}

const f = <const K extends string>(
	key: K,
	label: string,
	area: FeatureArea,
	source: FeatureSource,
	measures: string,
): FeatureDef & { readonly key: K } => ({ key, label, area, source, measures })

export const FEATURES = [
	// Customer data
	f("traces", "Traces", "data", "warehouse", "sent spans"),
	f("logs", "Logs", "data", "warehouse", "sent logs"),
	f("metrics", "Metrics", "data", "warehouse", "sent metrics"),
	f("profiling", "Continuous profiling", "data", "warehouse", "sent profiles"),
	f("session_replay", "Session replay", "data", "warehouse", "recorded a replay"),
	f("product_analytics", "Product analytics events", "data", "warehouse", "sent product events"),
	f("person_properties", "Person properties", "data", "warehouse", "set person properties"),
	f("llm_observability", "LLM observability", "data", "warehouse", "sent LLM call spans"),
	f("llm_evals", "LLM evals", "data", "warehouse", "recorded an evaluation"),
	f("ci_visibility", "CI visibility", "data", "warehouse", "sent CI runs"),
	f("cost_data", "Cost sources", "data", "warehouse", "imported cost rows"),
	f("search_console", "Search Console", "data", "warehouse", "imported Search Console rows"),
	f("aws_metrics", "AWS metrics", "data", "warehouse", "imported AWS metrics"),
	f("infra_metrics", "Infra metrics", "data", "warehouse", "sent host or container metrics"),
	f("end_user_activity", "End-user activity", "data", "warehouse", "spans carried user ids"),
	// Alerting
	f("smart_alerts", "Smart alerts (anomaly)", "alerting", "warehouse", "anomaly rules evaluated"),
	f("custom_alert_rules", "Custom alert rules", "alerting", "warehouse", "own rules evaluated"),
	f("uptime_checks", "Uptime monitors", "alerting", "warehouse", "uptime checks ran"),
	f("slos", "SLOs", "alerting", "warehouse", "burn-rate rules evaluated"),
	// AI
	f("mcp", "MCP tool calls", "ai", "ai", "called an MCP tool"),
	f("mcp_run_sql", "MCP run_sql", "ai", "ai", "called run_sql over MCP"),
	f("ai_chat", "AI chat (in app)", "ai", "ai", "sent a chat turn"),
	// Dashboard pages
	f("page_services", "Services", "dashboard", "page", "opened the page"),
	f("page_traces", "Traces explorer", "dashboard", "page", "opened the page"),
	f("page_logs", "Logs explorer", "dashboard", "page", "opened the page"),
	f("page_metrics", "Metrics explorer", "dashboard", "page", "opened the page"),
	f("page_errors", "Errors", "dashboard", "page", "opened the page"),
	f("page_dashboards", "Dashboards", "dashboard", "page", "opened the page"),
	f("page_alerts", "Alerts", "dashboard", "page", "opened the page"),
	f("page_infra", "Infrastructure", "dashboard", "page", "opened the page"),
	f("page_service_map", "Service map", "dashboard", "page", "opened the page"),
	f("page_analytics", "Web analytics", "dashboard", "page", "opened the page"),
	f("page_users", "Users", "dashboard", "page", "opened the page"),
	f("page_replays", "Replays", "dashboard", "page", "opened the page"),
	f("page_product_analytics", "Product analytics", "dashboard", "page", "opened the page"),
	f("page_agent_sessions", "Agent sessions", "dashboard", "page", "opened the page"),
	f("page_code_review", "Code review", "dashboard", "page", "opened the page"),
	f("page_status_pages", "Status pages", "dashboard", "page", "opened the page"),
	f("page_security", "Security", "dashboard", "page", "opened the page"),
	f("page_cost", "Cost", "dashboard", "page", "opened the page"),
	f("page_sources", "Sources", "dashboard", "page", "opened the page"),
	f("page_integrations", "Integrations", "dashboard", "page", "opened the page"),
	f("page_investigations", "Investigations", "dashboard", "page", "opened the page"),
	f("page_anomalies", "Anomalies", "dashboard", "page", "opened the page"),
	f("page_recommendations", "Recommendations", "dashboard", "page", "opened the page"),
	f("page_mcp_servers", "MCP servers", "dashboard", "page", "opened the page"),
	// API writes
	f("api_dashboard_writes", "Dashboard edits", "dashboard", "api", "created or edited a dashboard"),
	f("api_alert_rule_writes", "Alert rule edits", "alerting", "api", "created or edited an alert rule"),
	f("api_status_page_writes", "Status page edits", "platform", "api", "created or edited a status page"),
	f("api_ios_app", "iOS app", "platform", "api", "registered a device"),
	f("api_cli_login", "CLI sign-in", "platform", "api", "signed in with the CLI"),
	f(
		"api_integration_connects",
		"Integration connects",
		"integrations",
		"api",
		"started an integration connect",
	),
	// Postgres "set up"
	f("pg_dashboards", "Dashboards created", "dashboard", "postgres", "created a dashboard"),
	f("pg_alert_rules", "Alert rules created", "alerting", "postgres", "created an alert rule"),
	f("pg_investigations", "AI investigations", "ai", "postgres", "started an investigation"),
	f("pg_pr_reviews", "PR reviews", "ai", "postgres", "got a PR review"),
	f("pg_mcp_clients", "MCP clients connected", "ai", "postgres", "connected an MCP client"),
	f("pg_api_keys", "API keys", "platform", "postgres", "created an API key"),
	f("pg_uptime_monitors", "Uptime monitors created", "alerting", "postgres", "created a monitor"),
	f("pg_status_pages", "Status pages created", "platform", "postgres", "created a status page"),
	f("pg_escalations", "Issue escalations", "alerting", "postgres", "escalated an issue"),
	f("pg_security_audit", "Security audit targets", "platform", "postgres", "added an audit target"),
	f("pg_scrape_targets", "Prometheus scrape targets", "integrations", "postgres", "added a scrape target"),
	f("pg_mobile_devices", "iOS app devices", "platform", "postgres", "registered a device"),
	f("pg_chat_bot", "Slack / Discord bot", "integrations", "postgres", "installed the bot"),
	f("pg_dashboard_shares", "Shared dashboards", "dashboard", "postgres", "shared a dashboard"),
	f("pg_ingest_rules", "Ingest rules", "platform", "postgres", "created an ingest rule"),
	f("pg_sampling", "Sampling policies", "platform", "postgres", "created a sampling policy"),
	f("pg_byo_clickhouse", "Bring-your-own ClickHouse", "platform", "postgres", "connected ClickHouse"),
	f("pg_error_prs", "Error fix PRs", "ai", "postgres", "opened an error fix PR"),
	f("pg_slos", "SLOs created", "alerting", "postgres", "created an SLO"),
	f("pg_oncall", "On-call schedules", "alerting", "postgres", "created a schedule"),
	f("pg_escalation_chains", "Escalation chains", "alerting", "postgres", "created a chain"),
	f("pg_alert_flows", "Alert flows", "alerting", "postgres", "created a flow"),
	f("pg_cost_sources", "Cost sources connected", "integrations", "postgres", "connected a cost source"),
] as const satisfies ReadonlyArray<FeatureDef>

export type FeatureKey = (typeof FEATURES)[number]["key"]

export const WINDOWS = [7, 30, 90] as const
export type WindowDays = (typeof WINDOWS)[number]

export const WEEKS_SHOWN = 12

export interface WindowStats {
	readonly orgs: number
	/** Orgs in the window before this one, same length; null when collected data does not reach it. */
	readonly prevOrgs: number | null
	/** Orgs active on 3 or more distinct days in the window. */
	readonly repeatOrgs: number
	readonly payingOrgs: number
	readonly events: number
}

export type Tier = "core" | "build" | "watch" | "cut"

export interface FeatureSummary {
	readonly def: FeatureDef
	readonly windows: Readonly<Record<WindowDays, WindowStats>>
	/** Orgs per week, oldest first, {@link WEEKS_SHOWN} entries. */
	readonly weekly: ReadonlyArray<number>
	/** Postgres features only: orgs that ever set it up, and how many did so first in the last 30 days. */
	readonly ever: { readonly orgs: number; readonly first30d: number } | null
	readonly tier: Tier
	/**
	 * Unix ms its data reaches while one of its sources is still backfilling (or stuck) far behind
	 * the others; null when the feature is current.
	 */
	readonly dataThrough: number | null
}

export interface CollectorStatus {
	/** Start of the next hour to collect, unix ms, over sources that are not far behind; null before the first run. */
	readonly collectedThrough: number | null
	/** The most advanced source's next hour, unix ms: when it falls behind, collection has stopped. */
	readonly newestThrough: number | null
	readonly lastRun: {
		readonly startedAt: number
		readonly finishedAt: number | null
		readonly status: "running" | "ok" | "error"
		readonly error: string | null
	} | null
}

export interface InventoryView {
	readonly generatedAt: number
	/** Orgs that sent any data, per window: the denominator for tiers. */
	readonly activeOrgs: Readonly<Record<WindowDays, number>>
	readonly payingOrgs: number
	readonly features: ReadonlyArray<FeatureSummary>
	readonly collector: CollectorStatus
}

export interface FeatureOrgRow {
	readonly orgId: string
	readonly activeDays: number
	readonly events: number
	/** Last active UTC day, unix ms. */
	readonly lastSeen: number
	readonly plan: string | null
	readonly paying: boolean
}

export interface FeatureOrgsView {
	readonly def: FeatureDef
	readonly window: WindowDays
	readonly orgs: ReadonlyArray<FeatureOrgRow>
}

/**
 * The verdict for a feature from its 30-day reach and how many come back. `activeOrgs30` is the
 * number of orgs that sent any data in 30 days.
 */
export const tierOf = (stats: WindowStats, activeOrgs30: number): Tier => {
	if (stats.orgs <= 3) return "cut"
	const reach = Option.getOrElse(Num.divide(stats.orgs, activeOrgs30), () => 0)
	if (reach >= 0.4) return "core"
	const comesBack = Option.getOrElse(Num.divide(stats.repeatOrgs, stats.orgs), () => 0)
	return reach >= 0.15 && comesBack >= 0.25 ? "build" : "watch"
}
