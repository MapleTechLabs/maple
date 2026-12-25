/**
 * Every page, registered once behind a section-level dynamic `import()` so cold loads only
 * download the shell and the active route section. Adding a page: register it in its section
 * module (or append a `lazyPage` / `lazyPages` entry below) and include its route tags here.
 * A shell route without a page renders the not-found body.
 */
import { lazyPage, lazyPages, type PageEntry } from "./pages"

export const nativeEntries: ReadonlyArray<PageEntry> = [
	// Core telemetry & services
	lazyPage(["Home"], () => import("../pages/overview").then((m) => m.page.native)),
	lazyPages(["Services", "Service"], () => import("./sections/services").then((m) => m.entries)),
	lazyPage(["ServiceMap"], () => import("../pages/service-map").then((m) => m.page.native)),
	lazyPages(["Metrics", "Metric"], () =>
		import("../pages/metrics").then((m) => [m.browsePage.native, m.metricPage.native]),
	),
	lazyPages(["Errors", "ErrorIssue"], () => import("./sections/errors").then((m) => m.entries)),
	lazyPages(["Traces", "Trace"], () => import("./sections/traces").then((m) => m.entries)),
	lazyPages(["Logs", "Log"], () => import("./sections/logs").then((m) => m.entries)),

	// Alerts, on-call, flows & status pages
	lazyPages(
		[
			"Alerts",
			"AlertsSection",
			"AlertIncident",
			"AlertRule",
			"AlertsCreate",
			"AlertsUptimeMonitor",
			"AlertsUptimeNew",
			"AlertsSlo",
			"AlertsSloNew",
			"AlertsSchedule",
			"AlertsScheduleNew",
			"AlertsEscalationChainNew",
			"AlertsEscalationChain",
			"SmartAlerts",
			"Anomaly",
			"Recommendation",
		],
		() => import("./sections/alerts").then((m) => m.entries),
	),
	lazyPages(["AlertFlows", "AlertFlowNew", "AlertFlow", "AlertFlowRun"], () =>
		import("./sections/alert-flows").then((m) => m.entries),
	),
	lazyPages(["StatusPages", "StatusPageNew", "StatusPage", "StatusPageView"], () =>
		import("./sections/status-pages").then((m) => m.entries),
	),

	// Infrastructure & cloud integrations
	lazyPages(
		[
			"Infra",
			"InfraHosts",
			"InfraHost",
			"InfraContainers",
			"InfraContainer",
			"InfraKubernetesPods",
			"InfraKubernetesPod",
			"InfraKubernetesNodes",
			"InfraKubernetesNode",
			"InfraKubernetesWorkloads",
			"InfraKubernetesWorkload",
			"InfraKubernetesServices",
			"InfraKubernetesService",
		],
		() => import("./sections/infra").then((m) => m.entries),
	),
	lazyPages(
		[
			"InfraRailway",
			"InfraRailwayService",
			"InfraVercel",
			"InfraVercelProject",
			"InfraSupabase",
			"InfraSupabaseProject",
			"InfraPlanetscale",
			"InfraPlanetscaleDatabase",
			"InfraAws",
			"InfraAwsResource",
			"InfraGcp",
			"InfraGcpResource",
			"InfraCloudflare",
			"InfraCloudflareWorker",
			"InfraCloudflareZone",
		],
		() => import("./sections/infra-integrations").then((m) => m.entries),
	),

	// Dashboards, Code Review & Security
	lazyPages(["Dashboards", "Dashboard", "DashboardsTemplates", "DashboardWidget"], () =>
		import("./sections/dashboards").then((m) => m.entries),
	),
	lazyPages(
		[
			"CodeReview",
			"CodeReviewIssues",
			"CodeReviewPullRequests",
			"CodeReviewTeam",
			"CodeReviewSettings",
			"CodeReviewCi",
		],
		() => import("./sections/code-review").then((m) => m.entries),
	),
	lazyPages(
		[
			"SecurityCode",
			"SecurityCodeFindings",
			"SecurityCodeRuns",
			"SecurityExposure",
			"SecurityRuntimes",
			"SecurityCloud",
			"SecurityCloudFinding",
			"SecurityDevices",
			"SecurityFindings",
			"SecurityCompliance",
			"SecurityDependencies",
			"SecuritySecrets",
			"SecurityIac",
			"SecurityAuditLog",
			"SecurityDetections",
			"SecurityDetectionNew",
			"SecurityRun",
			"SecurityFinding",
		],
		() => import("./sections/security").then((m) => m.entries),
	),

	// AI Agents, MCP & Deployments
	lazyPages(
		[
			"AgentSessions",
			"AgentSession",
			"AgentSessionTools",
			"AgentSessionTool",
			"AgentSessionEvals",
			"AgentSessionEvaluator",
		],
		() =>
			import("../pages/agent-sessions").then((m) => [
				m.agentSessionsPage.native,
				m.toolsPage.native,
				m.evalsPage.native,
				m.evaluatorPage.native,
				m.toolPage.native,
				m.sessionPage.native,
			]),
	),
	lazyPages(["McpServers", "McpServer", "McpServerTool", "McpServerSessions", "McpServerSession"], () =>
		import("../pages/mcp").then((m) => [
			m.serversPage.native,
			m.serverPage.native,
			m.toolPage.native,
			m.sessionsPage.native,
			m.sessionPage.native,
		]),
	),
	lazyPage(["Deployments"], () => import("../pages/deployments").then((m) => m.page.native)),

	// Integrations, Investigations, Settings & Sources
	lazyPage(["Migration"], () => import("../pages/migration").then((m) => m.page.native)),
	lazyPage(["Integrations"], () => import("../pages/integrations").then((m) => m.page.native)),
	lazyPages(["Investigations", "Investigation"], () =>
		import("./sections/investigations").then((m) => m.entries),
	),
	lazyPages(
		["Settings", "IngestRuleNew", "IngestRule", "BillingAiCredits", "RoleEditor", "Mcp", "Account"],
		() => import("./sections/settings").then((m) => m.entries),
	),
	lazyPages(["Sources", "SourcesNew", "Source"], () => import("./sections/sources").then((m) => m.entries)),

	// Replays, Users, Analytics, Cost & Share
	lazyPages(["Replays", "Replay"], () =>
		import("../pages/replays").then((m) => [m.listPage.native, m.detailPage.native]),
	),
	lazyPages(["Users", "UserDetail"], () =>
		import("../pages/users").then((m) => [m.listPage.native, m.detailPage.native]),
	),
	lazyPage(["Share"], () => import("../pages/share").then((m) => m.page.native)),
	lazyPages(["Analytics", "ProductAnalytics"], () => import("./sections/analytics").then((m) => m.entries)),
	lazyPages(["Cost", "CostBudgets", "CostBudgetNew"], () =>
		import("./sections/cost").then((m) => m.entries),
	),
]
