import {
	AlertRuleId,
	AnomalyIncidentId,
	DashboardId,
	END_USER_ID_MAX_LENGTH,
	ErrorIssueId,
} from "@maple/domain/http"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { pipe, Schema, Record as Rec, Option } from "effect"
import * as Route from "./parser"
import { query, schemaSegment, slash } from "./parser"
import { AppRoute } from "./app-route"
import * as Search from "./search"
import {
	boundedRestSegments,
	boundedSegment,
	mapBiparser,
	optionalLiteralSegment,
	path,
	restSegments,
	segment,
} from "./segment"
import { tanstackSearch } from "./tanstack-search"

const search = <A, I>(schema: Schema.Codec<A, I>) => query(tanstackSearch(schema))

const WorkloadKind = Search.InfraKubernetesWorkloadParams.fields.kind

/**
 * `/settings/<tab>`, the tab a path segment. An old `?tab=` link parses into `legacyTab`, and
 * `routeRedirect` moves it to its path.
 */
const settingsUrl = mapBiparser(
	pipe(
		path("settings"),
		slash(optionalLiteralSegment(Search.settingsTabValues)),
		search(Search.SettingsQuery),
	),
	({ segment, search: { tab, ...rest } }): { readonly search: typeof Search.SettingsSearch.Type } => ({
		search: { ...rest, tab: segment, legacyTab: tab },
	}),
	({ search: { tab, legacyTab, ...rest } }) => ({
		...Option.match(Option.fromUndefinedOr(tab), {
			onNone: () => undefined,
			onSome: (tab) => ({ segment: tab }),
		}),
		search: { ...rest, tab: legacyTab },
	}),
)

/** One biparser per route tag: parses URLs and prints them back (`hrefOf`). */
const routers = {
	Home: pipe(Route.root, search(Search.HomeSearch), Route.mapTo(AppRoute.Home)),
	Account: pipe(path("account"), search(Search.AccountSearch), Route.mapTo(AppRoute.Account)),
	CliLogin: pipe(path("cli-login"), search(Search.CliLoginSearch), Route.mapTo(AppRoute.CliLogin)),
	Connectors: pipe(path("connectors"), search(Search.ConnectorsSearch), Route.mapTo(AppRoute.Connectors)),
	Developer: pipe(path("developer"), search(Search.DeveloperSearch), Route.mapTo(AppRoute.Developer)),
	Integrations: pipe(
		path("integrations"),
		search(Search.IntegrationsSearch),
		Route.mapTo(AppRoute.Integrations),
	),
	Mcp: pipe(path("mcp"), Route.mapTo(AppRoute.Mcp)),
	Deployments: pipe(
		path("code-review", "deployments"),
		search(Search.DeploymentsSearch),
		Route.mapTo(AppRoute.Deployments),
	),
	// Deployments before they moved under Review & CI; `routeRedirect` sends old links on.
	DeploymentsLegacy: pipe(
		path("deployments"),
		search(Search.DeploymentsSearch),
		Route.mapTo(AppRoute.DeploymentsLegacy),
	),
	McpAuthorize: pipe(
		path("mcp-authorize"),
		search(Search.McpAuthorizeSearch),
		Route.mapTo(AppRoute.McpAuthorize),
	),
	OrgRequired: pipe(
		path("org-required"),
		search(Search.OrgRequiredSearch),
		Route.mapTo(AppRoute.OrgRequired),
	),
	QuickStart: pipe(path("quick-start"), search(Search.QuickStartSearch), Route.mapTo(AppRoute.QuickStart)),
	SelectPlan: pipe(path("select-plan"), search(Search.SelectPlanSearch), Route.mapTo(AppRoute.SelectPlan)),
	ServiceMap: pipe(path("service-map"), search(Search.ServiceMapSearch), Route.mapTo(AppRoute.ServiceMap)),
	Settings: pipe(settingsUrl, Route.mapTo(AppRoute.Settings)),
	Sources: pipe(path("sources"), search(Search.SourcesSearch), Route.mapTo(AppRoute.Sources)),
	SourcesNew: pipe(
		path("sources", "new"),
		search(Search.SourcesNewSearch),
		Route.mapTo(AppRoute.SourcesNew),
	),
	Source: pipe(
		path("sources"),
		slash(segment("sourceId")),
		search(Search.SourceSearch),
		Route.mapTo(AppRoute.Source),
	),
	SignIn: pipe(path("sign-in"), search(Search.SignInSearch), Route.mapTo(AppRoute.SignIn)),
	SignUp: pipe(path("sign-up"), search(Search.SignUpSearch), Route.mapTo(AppRoute.SignUp)),
	Unsubscribe: pipe(
		path("unsubscribe"),
		search(Search.UnsubscribeSearch),
		Route.mapTo(AppRoute.Unsubscribe),
	),
	AgentSession: pipe(
		path("agent-sessions"),
		slash(segment("sessionId")),
		search(Search.AgentSessionSearch),
		Route.mapTo(AppRoute.AgentSession),
	),
	AlertRule: pipe(
		path("alerts", "rules"),
		slash(schemaSegment("ruleId", AlertRuleId)),
		search(Search.AlertRuleSearch),
		Route.mapTo(AppRoute.AlertRule),
	),
	// A rule's page before it moved under Rules; notifications still link here, `routeRedirect` sends them on.
	AlertRuleLegacy: pipe(
		path("alerts"),
		slash(schemaSegment("ruleId", AlertRuleId)),
		search(Search.AlertRuleSearch),
		Route.mapTo(AppRoute.AlertRuleLegacy),
	),
	AlertsCreate: pipe(
		path("alerts", "create"),
		search(Search.AlertsCreateSearch),
		Route.mapTo(AppRoute.AlertsCreate),
	),
	AlertsUptimeNew: pipe(
		path("alerts", "uptime", "new"),
		search(Search.AlertsUptimeNewSearch),
		Route.mapTo(AppRoute.AlertsUptimeNew),
	),
	AlertsUptimeMonitor: pipe(
		path("alerts", "uptime"),
		slash(segment("monitorId")),
		search(Search.AlertsUptimeMonitorSearch),
		Route.mapTo(AppRoute.AlertsUptimeMonitor),
	),
	AlertsSloNew: pipe(
		path("alerts", "slos", "new"),
		search(Search.AlertsSloNewSearch),
		Route.mapTo(AppRoute.AlertsSloNew),
	),
	AlertsSlo: pipe(
		path("alerts", "slos"),
		slash(segment("sloId")),
		search(Search.AlertsSloSearch),
		Route.mapTo(AppRoute.AlertsSlo),
	),
	AlertsScheduleNew: pipe(
		path("alerts", "schedules", "new"),
		search(Search.AlertsScheduleNewSearch),
		Route.mapTo(AppRoute.AlertsScheduleNew),
	),
	AlertsSchedule: pipe(
		path("alerts", "schedules"),
		slash(segment("scheduleId")),
		search(Search.AlertsScheduleSearch),
		Route.mapTo(AppRoute.AlertsSchedule),
	),
	AlertsEscalationChainNew: pipe(
		path("alerts", "escalation-chains", "new"),
		search(Search.AlertsEscalationChainSearch),
		Route.mapTo(AppRoute.AlertsEscalationChainNew),
	),
	AlertsEscalationChain: pipe(
		path("alerts", "escalation-chains"),
		slash(segment("chainId")),
		search(Search.AlertsEscalationChainSearch),
		Route.mapTo(AppRoute.AlertsEscalationChain),
	),
	AlertFlows: pipe(path("alerts", "flows"), Route.mapTo(AppRoute.AlertFlows)),
	AlertFlowNew: pipe(
		path("alerts", "flows", "new"),
		search(Search.AlertFlowNewSearch),
		Route.mapTo(AppRoute.AlertFlowNew),
	),
	AlertFlowRun: pipe(
		path("alerts", "flows", "runs"),
		slash(segment("runId")),
		Route.mapTo(AppRoute.AlertFlowRun),
	),
	AlertFlow: pipe(path("alerts", "flows"), slash(segment("flowId")), Route.mapTo(AppRoute.AlertFlow)),
	SmartAlerts: pipe(
		path("alerts", "smart"),
		search(Search.SmartAlertsSearch),
		Route.mapTo(AppRoute.SmartAlerts),
	),
	Migration: pipe(path("migration"), search(Search.MigrationSearch), Route.mapTo(AppRoute.Migration)),
	IngestRuleNew: pipe(
		path("settings", "ingestion", "rules", "new"),
		search(Search.IngestRuleNewSearch),
		Route.mapTo(AppRoute.IngestRuleNew),
	),
	IngestRule: pipe(
		path("settings", "ingestion", "rules"),
		slash(segment("ruleId")),
		Route.mapTo(AppRoute.IngestRule),
	),
	BillingAiCredits: pipe(path("settings", "billing", "ai-credits"), Route.mapTo(AppRoute.BillingAiCredits)),
	RoleEditor: pipe(path("settings", "roles"), slash(segment("roleId")), Route.mapTo(AppRoute.RoleEditor)),
	// Retired: `routeRedirect` sends it to `/status-pages/$pageId`.
	AlertsStatusPage: pipe(
		path("alerts", "status-pages"),
		slash(segment("pageId")),
		search(Search.AlertsStatusPageSearch),
		Route.mapTo(AppRoute.AlertsStatusPage),
	),
	StatusPages: pipe(path("status-pages"), Route.mapTo(AppRoute.StatusPages)),
	StatusPageNew: pipe(
		path("status-pages", "new"),
		search(Search.StatusPageNewSearch),
		Route.mapTo(AppRoute.StatusPageNew),
	),
	StatusPage: pipe(
		path("status-pages"),
		slash(segment("pageId")),
		search(Search.StatusPageSearch),
		Route.mapTo(AppRoute.StatusPage),
	),
	StatusPageView: pipe(
		path("status-pages"),
		slash(segment("pageId")),
		slash(path("view")),
		Route.mapTo(AppRoute.StatusPageView),
	),
	Anomaly: pipe(
		path("anomalies"),
		slash(schemaSegment("incidentId", AnomalyIncidentId)),
		Route.mapTo(AppRoute.Anomaly),
	),
	CodeReviewCi: pipe(
		path("code-review", "ci"),
		search(Search.CodeReviewCiSearch),
		Route.mapTo(AppRoute.CodeReviewCi),
	),
	CodeReviewTeam: pipe(
		path("code-review", "team"),
		search(Search.CodeReviewTeamSearch),
		Route.mapTo(AppRoute.CodeReviewTeam),
	),
	CodeReviewIssues: pipe(
		path("code-review", "issues"),
		search(Search.CodeReviewIssuesSearch),
		Route.mapTo(AppRoute.CodeReviewIssues),
	),
	CodeReviewPullRequests: pipe(
		path("code-review", "pull-requests"),
		search(Search.CodeReviewPullRequestsSearch),
		Route.mapTo(AppRoute.CodeReviewPullRequests),
	),
	CodeReviewSettings: pipe(path("code-review", "settings"), Route.mapTo(AppRoute.CodeReviewSettings)),
	Security: pipe(path("security"), Route.mapTo(AppRoute.Security)),
	SecurityCode: pipe(path("security", "code"), Route.mapTo(AppRoute.SecurityCode)),
	SecurityCodeFindings: pipe(
		path("security", "code", "findings"),
		search(Search.SecurityFindingsSearch),
		Route.mapTo(AppRoute.SecurityCodeFindings),
	),
	SecurityCodeRuns: pipe(
		path("security", "code", "runs"),
		search(Search.SecurityRunsSearch),
		Route.mapTo(AppRoute.SecurityCodeRuns),
	),
	SecurityExposure: pipe(path("security", "exposure"), Route.mapTo(AppRoute.SecurityExposure)),
	SecurityRuntimes: pipe(path("security", "runtimes"), Route.mapTo(AppRoute.SecurityRuntimes)),
	SecuritySecrets: pipe(path("security", "secrets"), Route.mapTo(AppRoute.SecuritySecrets)),
	SecurityIac: pipe(path("security", "iac"), Route.mapTo(AppRoute.SecurityIac)),
	SecurityDependencies: pipe(
		path("security", "dependencies"),
		search(Search.SecurityDependenciesSearch),
		Route.mapTo(AppRoute.SecurityDependencies),
	),
	SecurityCloudFinding: pipe(
		path("security", "cloud", "finding"),
		search(Search.SecurityCloudFindingSearch),
		Route.mapTo(AppRoute.SecurityCloudFinding),
	),
	SecurityCloud: pipe(
		path("security", "cloud"),
		search(Search.SecurityCloudSearch),
		Route.mapTo(AppRoute.SecurityCloud),
	),
	SecurityDevices: pipe(path("security", "devices"), Route.mapTo(AppRoute.SecurityDevices)),
	// All findings; before it, the code audit's findings, which `flaggedRouteRedirect` still sends on.
	SecurityFindings: pipe(
		path("security", "findings"),
		search(Search.SecurityAllFindingsSearch),
		Route.mapTo(AppRoute.SecurityFindings),
	),
	SecurityCompliance: pipe(
		path("security", "compliance"),
		search(Search.SecurityComplianceSearch),
		Route.mapTo(AppRoute.SecurityCompliance),
	),
	SecurityAuditLog: pipe(
		path("security", "audit-log"),
		search(Search.SecurityAuditLogSearch),
		Route.mapTo(AppRoute.SecurityAuditLog),
	),
	SecurityDetections: pipe(path("security", "detections"), Route.mapTo(AppRoute.SecurityDetections)),
	SecurityDetectionNew: pipe(
		path("security", "detections", "new"),
		search(Search.SecurityDetectionNewSearch),
		Route.mapTo(AppRoute.SecurityDetectionNew),
	),
	SecurityRun: pipe(
		path("security", "code", "runs"),
		slash(schemaSegment("runId", SecurityAuditRunId)),
		Route.mapTo(AppRoute.SecurityRun),
	),
	SecurityFinding: pipe(
		path("security", "code", "findings"),
		slash(schemaSegment("targetId", SecurityAuditTargetId)),
		slash(boundedSegment("fingerprint", 1024)),
		Route.mapTo(AppRoute.SecurityFinding),
	),
	// The code audit's pages before they moved under `/security/code`; `routeRedirect` sends them on.
	SecurityLegacyRuns: pipe(
		path("security", "runs"),
		search(Search.SecurityRunsSearch),
		Route.mapTo(AppRoute.SecurityLegacyRuns),
	),
	SecurityLegacyRun: pipe(
		path("security", "runs"),
		slash(schemaSegment("runId", SecurityAuditRunId)),
		Route.mapTo(AppRoute.SecurityLegacyRun),
	),
	SecurityLegacyFinding: pipe(
		path("security", "findings"),
		slash(schemaSegment("targetId", SecurityAuditTargetId)),
		slash(boundedSegment("fingerprint", 1024)),
		Route.mapTo(AppRoute.SecurityLegacyFinding),
	),
	Dashboard: pipe(
		path("dashboards"),
		slash(schemaSegment("dashboardId", DashboardId)),
		search(Search.DashboardSearch),
		Route.mapTo(AppRoute.Dashboard),
	),
	DashboardsTemplates: pipe(
		path("dashboards", "templates"),
		search(Search.DashboardsTemplatesSearch),
		Route.mapTo(AppRoute.DashboardsTemplates),
	),
	InfraLegacyHost: pipe(path("infra"), slash(segment("hostName")), Route.mapTo(AppRoute.InfraLegacyHost)),
	InfraDiscover: pipe(path("infra", "discover"), Route.mapTo(AppRoute.InfraDiscover)),
	Investigation: pipe(
		path("investigations"),
		slash(segment("id")),
		search(Search.InvestigationSearch),
		Route.mapTo(AppRoute.Investigation),
	),
	Log: pipe(path("logs"), slash(segment("logId")), Route.mapTo(AppRoute.Log)),
	Metric: pipe(
		path("metrics"),
		slash(segment("metricName")),
		search(Search.MetricSearch),
		Route.mapTo(AppRoute.Metric),
	),
	Recommendation: pipe(
		path("recommendations"),
		slash(segment("recommendationKey")),
		Route.mapTo(AppRoute.Recommendation),
	),
	// Retired with the Releases pages; `routeRedirect` sends both on.
	Release: pipe(
		path("releases"),
		slash(segment("commitSha")),
		search(Search.ReleaseSearch),
		Route.mapTo(AppRoute.Release),
	),
	Replay: pipe(
		path("replays"),
		slash(segment("sessionId")),
		search(Search.ReplaySearch),
		Route.mapTo(AppRoute.Replay),
	),
	Service: pipe(
		path("services"),
		slash(segment("serviceName")),
		search(Search.ServiceSearch),
		Route.mapTo(AppRoute.Service),
	),
	Share: pipe(
		path("share"),
		slash(segment("token")),
		search(Search.ShareSearch),
		Route.mapTo(AppRoute.Share),
	),
	Trace: pipe(
		path("traces"),
		slash(segment("traceId")),
		search(Search.TraceSearch),
		Route.mapTo(AppRoute.Trace),
	),
	AgentSessions: pipe(
		path("agent-sessions"),
		search(Search.AgentSessionsSearch),
		Route.mapTo(AppRoute.AgentSessions),
	),
	Alerts: pipe(path("alerts"), search(Search.AlertsSearch), Route.mapTo(AppRoute.Alerts)),
	AlertsSection: pipe(
		path("alerts"),
		slash(schemaSegment("section", Search.AlertsSection)),
		search(Search.AlertsHubSearch),
		Route.mapTo(AppRoute.AlertsSection),
	),
	Analytics: pipe(path("analytics"), search(Search.AnalyticsSearch), Route.mapTo(AppRoute.Analytics)),
	ProductAnalytics: pipe(
		path("product-analytics"),
		search(Search.ProductAnalyticsSearch),
		Route.mapTo(AppRoute.ProductAnalytics),
	),
	Anomalies: pipe(path("anomalies"), search(Search.AnomaliesSearch), Route.mapTo(AppRoute.Anomalies)),
	CodeReview: pipe(path("code-review"), search(Search.CodeReviewSearch), Route.mapTo(AppRoute.CodeReview)),
	Cost: pipe(path("cost"), search(Search.CostSearch), Route.mapTo(AppRoute.Cost)),
	CostBudgets: pipe(path("cost", "budgets"), Route.mapTo(AppRoute.CostBudgets)),
	CostBudgetNew: pipe(
		path("cost", "budgets", "new"),
		search(Search.CostBudgetNewSearch),
		Route.mapTo(AppRoute.CostBudgetNew),
	),
	Dashboards: pipe(path("dashboards"), search(Search.DashboardsSearch), Route.mapTo(AppRoute.Dashboards)),
	Errors: pipe(path("errors"), search(Search.ErrorsSearch), Route.mapTo(AppRoute.Errors)),
	Infra: pipe(path("infra"), search(Search.InfraSearch), Route.mapTo(AppRoute.Infra)),
	Investigations: pipe(
		path("investigations"),
		search(Search.InvestigationsSearch),
		Route.mapTo(AppRoute.Investigations),
	),
	Logs: pipe(path("logs"), search(Search.LogsSearch), Route.mapTo(AppRoute.Logs)),
	Metrics: pipe(path("metrics"), search(Search.MetricsSearch), Route.mapTo(AppRoute.Metrics)),
	Releases: pipe(path("releases"), search(Search.ReleasesSearch), Route.mapTo(AppRoute.Releases)),
	Replays: pipe(path("replays"), search(Search.ReplaysSearch), Route.mapTo(AppRoute.Replays)),
	Services: pipe(path("services"), search(Search.ServicesSearch), Route.mapTo(AppRoute.Services)),
	Traces: pipe(path("traces"), search(Search.TracesSearch), Route.mapTo(AppRoute.Traces)),
	Users: pipe(path("users"), search(Search.UsersSearch), Route.mapTo(AppRoute.Users)),
	UserDetail: pipe(
		path("users"),
		// The rest of the path: Cloudflare turns an encoded `%2F` in a user id back into a slash.
		slash(boundedRestSegments("userId", END_USER_ID_MAX_LENGTH)),
		search(Search.UserDetailSearch),
		Route.mapTo(AppRoute.UserDetail),
	),
	AgentSessionTool: pipe(
		path("agent-sessions", "tools"),
		slash(segment("toolName")),
		search(Search.AgentSessionToolSearch),
		Route.mapTo(AppRoute.AgentSessionTool),
	),
	AlertIncident: pipe(
		path("alerts", "incidents"),
		slash(segment("incidentId")),
		search(Search.AlertIncidentSearch),
		Route.mapTo(AppRoute.AlertIncident),
	),
	ErrorIssue: pipe(
		path("errors", "issues"),
		slash(schemaSegment("issueId", ErrorIssueId)),
		search(Search.ErrorIssueSearch),
		Route.mapTo(AppRoute.ErrorIssue),
	),
	InfraCloudflareZone: pipe(
		path("infra", "cloudflare"),
		slash(segment("zoneName")),
		search(Search.InfraCloudflareZoneSearch),
		Route.mapTo(AppRoute.InfraCloudflareZone),
	),
	InfraContainer: pipe(
		path("infra", "containers"),
		slash(segment("containerName")),
		search(Search.InfraContainerSearch),
		Route.mapTo(AppRoute.InfraContainer),
	),
	InfraHost: pipe(
		path("infra", "hosts"),
		slash(segment("hostName")),
		search(Search.InfraHostSearch),
		Route.mapTo(AppRoute.InfraHost),
	),
	InfraPlanetscaleDatabase: pipe(
		path("infra", "planetscale"),
		slash(segment("dbName")),
		search(Search.InfraPlanetscaleDatabaseSearch),
		Route.mapTo(AppRoute.InfraPlanetscaleDatabase),
	),
	InfraRailwayService: pipe(
		path("infra", "railway"),
		slash(segment("serviceId")),
		search(Search.InfraRailwayServiceSearch),
		Route.mapTo(AppRoute.InfraRailwayService),
	),
	InfraVercelProject: pipe(
		path("infra", "vercel"),
		slash(segment("projectId")),
		search(Search.InfraVercelProjectSearch),
		Route.mapTo(AppRoute.InfraVercelProject),
	),
	InfraSupabaseProject: pipe(
		path("infra", "supabase"),
		slash(segment("projectRef")),
		search(Search.InfraSupabaseProjectSearch),
		Route.mapTo(AppRoute.InfraSupabaseProject),
	),
	McpServers: pipe(path("mcp-servers"), search(Search.McpServersSearch), Route.mapTo(AppRoute.McpServers)),
	McpServer: pipe(
		path("mcp-servers"),
		slash(segment("serviceName")),
		search(Search.McpServersSearch),
		Route.mapTo(AppRoute.McpServer),
	),
	McpServerTool: pipe(
		path("mcp-servers"),
		slash(segment("serviceName")),
		slash(path("tools")),
		slash(segment("toolName")),
		search(Search.McpServersSearch),
		Route.mapTo(AppRoute.McpServerTool),
	),
	McpServerSessions: pipe(
		path("mcp-servers"),
		slash(segment("serviceName")),
		slash(path("sessions")),
		search(Search.McpServersSearch),
		Route.mapTo(AppRoute.McpServerSessions),
	),
	McpServerSession: pipe(
		path("mcp-servers"),
		slash(segment("serviceName")),
		slash(path("sessions")),
		slash(segment("sessionId")),
		search(Search.McpServersSearch),
		Route.mapTo(AppRoute.McpServerSession),
	),
	AgentSessionTools: pipe(
		path("agent-sessions", "tools"),
		search(Search.AgentSessionToolsSearch),
		Route.mapTo(AppRoute.AgentSessionTools),
	),
	AgentSessionEvals: pipe(
		path("agent-sessions", "evals"),
		search(Search.AgentSessionEvalsSearch),
		Route.mapTo(AppRoute.AgentSessionEvals),
	),
	AgentSessionEvaluator: pipe(
		path("agent-sessions", "evals"),
		slash(segment("name")),
		search(Search.AgentSessionEvaluatorSearch),
		Route.mapTo(AppRoute.AgentSessionEvaluator),
	),
	ErrorIssues: pipe(
		path("errors", "issues"),
		search(Search.ErrorIssuesSearch),
		Route.mapTo(AppRoute.ErrorIssues),
	),
	InfraCloudflare: pipe(
		path("infra", "cloudflare"),
		search(Search.InfraCloudflareSearch),
		Route.mapTo(AppRoute.InfraCloudflare),
	),
	InfraContainers: pipe(
		path("infra", "containers"),
		search(Search.InfraContainersSearch),
		Route.mapTo(AppRoute.InfraContainers),
	),
	InfraAws: pipe(path("infra", "aws"), search(Search.InfraAwsSearch), Route.mapTo(AppRoute.InfraAws)),
	InfraGcp: pipe(path("infra", "gcp"), search(Search.InfraGcpSearch), Route.mapTo(AppRoute.InfraGcp)),
	InfraHosts: pipe(
		path("infra", "hosts"),
		search(Search.InfraHostsSearch),
		Route.mapTo(AppRoute.InfraHosts),
	),
	InfraKubernetes: pipe(
		path("infra", "kubernetes"),
		search(Search.InfraKubernetesSearch),
		Route.mapTo(AppRoute.InfraKubernetes),
	),
	InfraPlanetscale: pipe(
		path("infra", "planetscale"),
		search(Search.InfraPlanetscaleSearch),
		Route.mapTo(AppRoute.InfraPlanetscale),
	),
	InfraRailway: pipe(
		path("infra", "railway"),
		search(Search.InfraRailwaySearch),
		Route.mapTo(AppRoute.InfraRailway),
	),
	InfraVercel: pipe(
		path("infra", "vercel"),
		search(Search.InfraVercelSearch),
		Route.mapTo(AppRoute.InfraVercel),
	),
	InfraSupabase: pipe(
		path("infra", "supabase"),
		search(Search.InfraSupabaseSearch),
		Route.mapTo(AppRoute.InfraSupabase),
	),
	DashboardWidget: pipe(
		path("dashboards"),
		slash(schemaSegment("dashboardId", DashboardId)),
		slash(path("widgets")),
		slash(segment("widgetId")),
		search(Search.DashboardWidgetSearch),
		Route.mapTo(AppRoute.DashboardWidget),
	),
	InfraCloudflareWorker: pipe(
		path("infra", "cloudflare", "workers"),
		slash(segment("scriptName")),
		search(Search.InfraCloudflareWorkerSearch),
		Route.mapTo(AppRoute.InfraCloudflareWorker),
	),
	InfraAwsResource: pipe(
		path("infra", "aws"),
		slash(segment("kind")),
		slash(restSegments("name")),
		search(Search.InfraAwsResourceSearch),
		Route.mapTo(AppRoute.InfraAwsResource),
	),
	InfraGcpResource: pipe(
		path("infra", "gcp"),
		slash(segment("service")),
		slash(segment("name")),
		search(Search.InfraGcpResourceSearch),
		Route.mapTo(AppRoute.InfraGcpResource),
	),
	InfraKubernetesNode: pipe(
		path("infra", "kubernetes", "nodes"),
		slash(segment("nodeName")),
		search(Search.InfraKubernetesNodeSearch),
		Route.mapTo(AppRoute.InfraKubernetesNode),
	),
	InfraKubernetesPod: pipe(
		path("infra", "kubernetes", "pods"),
		slash(segment("podName")),
		search(Search.InfraKubernetesPodSearch),
		Route.mapTo(AppRoute.InfraKubernetesPod),
	),
	InfraKubernetesService: pipe(
		path("infra", "kubernetes", "services"),
		slash(segment("serviceName")),
		search(Search.InfraKubernetesServiceSearch),
		Route.mapTo(AppRoute.InfraKubernetesService),
	),
	InfraKubernetesNodes: pipe(
		path("infra", "kubernetes", "nodes"),
		search(Search.InfraKubernetesNodesSearch),
		Route.mapTo(AppRoute.InfraKubernetesNodes),
	),
	InfraKubernetesPods: pipe(
		path("infra", "kubernetes", "pods"),
		search(Search.InfraKubernetesPodsSearch),
		Route.mapTo(AppRoute.InfraKubernetesPods),
	),
	InfraKubernetesServices: pipe(
		path("infra", "kubernetes", "services"),
		search(Search.InfraKubernetesServicesSearch),
		Route.mapTo(AppRoute.InfraKubernetesServices),
	),
	InfraKubernetesWorkloads: pipe(
		path("infra", "kubernetes", "workloads"),
		search(Search.InfraKubernetesWorkloadsSearch),
		Route.mapTo(AppRoute.InfraKubernetesWorkloads),
	),
	InfraKubernetesWorkload: pipe(
		path("infra", "kubernetes", "workloads"),
		slash(schemaSegment("kind", WorkloadKind)),
		slash(segment("workloadName")),
		search(Search.InfraKubernetesWorkloadSearch),
		Route.mapTo(AppRoute.InfraKubernetesWorkload),
	),
	// Index paths with no page of their own; `routeRedirect` sends them to the closest live page.
	AlertIncidentsIndex: pipe(path("alerts", "incidents"), Route.mapTo(AppRoute.AlertIncidentsIndex)),
	RecommendationsIndex: pipe(path("recommendations"), Route.mapTo(AppRoute.RecommendationsIndex)),
} as const

// Literal routes come before the param routes that would also match them (`/infra/hosts`).
const appRouteParser = Route.oneOf(
	routers.AlertFlowNew,
	routers.AlertFlowRun,
	routers.AlertFlow,
	routers.AlertFlows,
	routers.SmartAlerts,
	routers.Migration,
	routers.AlertsSection,
	routers.AlertsCreate,
	routers.AlertsUptimeNew,
	routers.AlertsUptimeMonitor,
	routers.AlertsSloNew,
	routers.AlertsSlo,
	routers.AlertsScheduleNew,
	routers.AlertsSchedule,
	routers.AlertsEscalationChainNew,
	routers.AlertsEscalationChain,
	routers.IngestRuleNew,
	routers.IngestRule,
	routers.BillingAiCredits,
	routers.AlertsStatusPage,
	routers.StatusPageNew,
	routers.StatusPageView,
	routers.StatusPage,
	routers.DashboardsTemplates,
	routers.SourcesNew,
	routers.InfraDiscover,
	routers.InfraCloudflare,
	routers.InfraContainers,
	routers.InfraAws,
	routers.InfraGcp,
	routers.InfraHosts,
	routers.InfraKubernetes,
	routers.InfraPlanetscale,
	routers.InfraRailway,
	routers.InfraVercel,
	routers.InfraSupabase,
	routers.McpServerSession,
	routers.McpServerSessions,
	routers.McpServerTool,
	routers.McpServer,
	routers.AgentSessionTools,
	routers.AgentSessionEvals,
	routers.ErrorIssues,
	routers.UserDetail,
	...Rec.values(routers),
)

export const urlToAppRoute = Route.parseUrlWithFallback(appRouteParser, AppRoute.NotFound)

/** A path as its route's template (`/alerts/on-call`, `/services/:id`); `None` when no route reads it. */
export const pathTemplateOf = Route.pathTemplateOf(appRouteParser)

// Built once: list rows print an href each, and a spread of every router per call dominated their render.
const printers = { ...routers, NotFound: ({ path }: { readonly path: string }) => path }

/** The URL a route prints to; `urlToAppRoute` of it gives the route back. */
export const hrefOf = (route: AppRoute): string => AppRoute.match<string>(route, printers)
