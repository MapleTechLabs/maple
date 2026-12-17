// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Every page, registered once. Adding a page: import its module and append its entry below; that
 * is the only shared file a page touches. A shell route without a page renders the not-found body.
 */
import type { NativePageEntry } from "./pages"
import * as AgentSessionsNative from "../pages/agent-sessions"
import * as McpNative from "../pages/mcp"
import * as DeploymentsNative from "../pages/deployments"
import * as AlertEditor from "../pages/alerts/rule-editor"
import * as AlertsHub from "../pages/alerts/hub"
import * as AnomalyDetail from "../pages/anomalies"
import * as AlertIncident from "../pages/alerts/incident"
import * as AlertRule from "../pages/alerts/rule"
import * as AlertsUptimeMonitor from "../pages/alerts/uptime-monitor"
import * as AlertsUptimeNew from "../pages/alerts/uptime-form"
import * as AlertsSlo from "../pages/alerts/slo"
import * as AlertsSloNew from "../pages/alerts/slo-form"
import * as AlertsSchedule from "../pages/alerts/schedule"
import * as AlertsScheduleNew from "../pages/alerts/schedule-form"
import * as AlertsEscalationChain from "../pages/alerts/escalation-chain"
import * as AlertFlowEditor from "../pages/alerts/flows/editor"
import * as AlertFlows from "../pages/alerts/flows/list"
import * as AlertFlowRun from "../pages/alerts/flows/run"
import * as SmartAlerts from "../pages/alerts/smart"
import * as IngestRuleEditor from "../pages/settings/ingest-rule"
import * as BillingAiCredits from "../pages/settings/ai-credits"
import * as RoleEditor from "../pages/settings/role"
import * as DashboardsList from "../pages/dashboards/list"
import * as DashboardTemplates from "../pages/dashboards/templates"
import * as DashboardView from "../pages/dashboards/view"
import * as DashboardWidget from "../pages/dashboards/widget"
import * as CodeReviewAnalytics from "../pages/code-review/analytics"
import * as CodeReviewCi from "../pages/code-review/ci"
import * as CodeReviewIssues from "../pages/code-review/issues"
import * as CodeReviewPullRequests from "../pages/code-review/pull-requests"
import * as CodeReviewTeam from "../pages/code-review/team"
import * as CodeReviewSettings from "../pages/code-review/settings"
import * as SecurityAuditLog from "../pages/security/audit-log"
import * as SecurityDetectionNew from "../pages/security/detection-form"
import * as SecurityDetections from "../pages/security/detections"
import * as SecurityDependencies from "../pages/security/dependencies"
import * as SecurityFinding from "../pages/security/finding"
import * as SecurityRun from "../pages/security/run"
import * as SecurityTabs from "../pages/security/tabs"
import * as SecurityTelemetry from "../pages/security/telemetry"
import * as SecurityCloud from "../pages/security/cloud"
import * as SecurityDevices from "../pages/security/devices"
import * as SecurityFindings from "../pages/security/findings"
import * as SecurityCompliance from "../pages/security/compliance"
import * as SecurityRepoScan from "../pages/security/repo-scan"
import * as ErrorsHub from "../pages/errors"
import * as ErrorIssue from "../pages/error-issue"
import * as InfraContainer from "../pages/infra/container-detail"
import * as InfraContainers from "../pages/infra/containers-list"
import * as InfraHost from "../pages/infra/host-detail"
import * as InfraHosts from "../pages/infra/hosts-list"
import * as InfraKubernetesNode from "../pages/infra/node-detail"
import * as InfraKubernetesNodes from "../pages/infra/nodes-list"
import * as InfraKubernetesPod from "../pages/infra/pod-detail"
import * as InfraKubernetesPods from "../pages/infra/pods-list"
import * as InfraKubernetesService from "../pages/infra/service-lens"
import * as InfraOverview from "../pages/infra/overview"
import * as InfraKubernetesWorkload from "../pages/infra/workload-detail"
import * as InfraKubernetesWorkloads from "../pages/infra/workloads-list"
import * as InfraCloudflare from "../pages/infra-integrations/cloudflare-list"
import * as InfraCloudflareWorker from "../pages/infra-integrations/cloudflare-worker"
import * as InfraCloudflareZone from "../pages/infra-integrations/cloudflare-zone"
import * as InfraAws from "../pages/infra-integrations/aws-list"
import * as InfraAwsResource from "../pages/infra-integrations/aws-resource"
import * as InfraGcp from "../pages/infra-integrations/gcp-list"
import * as InfraGcpWorkload from "../pages/infra-integrations/gcp-workload"
import * as InfraPlanetscaleDatabase from "../pages/infra-integrations/planetscale-db"
import * as InfraPlanetscale from "../pages/infra-integrations/planetscale-list"
import * as InfraRailway from "../pages/infra-integrations/railway-list"
import * as InfraRailwayService from "../pages/infra-integrations/railway-service"
import * as InfraVercel from "../pages/infra-integrations/vercel-list"
import * as InfraVercelProject from "../pages/infra-integrations/vercel-project"
import * as InfraSupabase from "../pages/infra-integrations/supabase-list"
import * as InfraSupabaseProject from "../pages/infra-integrations/supabase-project"
import * as Integrations from "../pages/integrations"
import * as InvestigationDetail from "../pages/investigations/detail"
import * as InvestigationsList from "../pages/investigations/list"
import * as LogsList from "../pages/logs/list"
import * as LogPage from "../pages/logs/log"
import * as Metrics from "../pages/metrics"
import * as TraceDetail from "../pages/traces/trace"
import * as TracesList from "../pages/traces/list"
import * as Analytics from "../pages/analytics"
import * as ProductAnalytics from "../pages/product-analytics"
import * as Cost from "../pages/cost/main"
import * as CostBudgetNew from "../pages/cost/budget-form"
import * as CostBudgets from "../pages/cost/budgets"
import * as Overview from "../pages/overview"
import * as Recommendation from "../pages/recommendations"
import * as ServiceMap from "../pages/service-map"
import * as Replays from "../pages/replays"
import * as Users from "../pages/users"
import * as ServicesList from "../pages/services"
import * as ServiceDetail from "../pages/service-detail"
import * as Settings from "../pages/settings/page"
import * as Account from "../pages/settings/account"
import * as McpPage from "../pages/settings/mcp"
import * as Share from "../pages/share"
import * as SourcesList from "../pages/sources"
import * as SourcesNew from "../pages/sources/connect"
import * as SourceDetail from "../pages/sources/detail"
import * as StatusPageBuilder from "../pages/status-pages/builder"
import * as StatusPageEditor from "../pages/status-pages/editor"
import * as StatusPagesList from "../pages/status-pages/list"
import * as StatusPageViewer from "../pages/status-pages/viewer"

export const nativeEntries: ReadonlyArray<NativePageEntry> = [
	ServicesList.listPage.native,
	Overview.page.native,
	Metrics.browsePage.native,
	Metrics.metricPage.native,
	ErrorsHub.hubPage.native,
	ErrorIssue.page.native,
	TracesList.page.native,
	TraceDetail.page.native,
	LogsList.page.native,
	LogPage.page.native,
	ServiceDetail.detailPage.native,
	AlertsHub.page.native,
	AlertIncident.page.native,
	AlertRule.page.native,
	AlertsUptimeMonitor.page.native,
	AlertsUptimeNew.page.native,
	AlertsSlo.page.native,
	AlertsSloNew.page.native,
	AlertsSchedule.page.native,
	AlertsScheduleNew.page.native,
	AlertsEscalationChain.page.native,
	AlertFlows.page.native,
	AlertFlowEditor.page.native,
	AlertFlowRun.page.native,
	SmartAlerts.page.native,
	StatusPagesList.page.native,
	StatusPageBuilder.page.native,
	StatusPageEditor.page.native,
	StatusPageViewer.page.native,
	AlertEditor.page.native,
	ServiceMap.page.native,
	InfraHosts.page.native,
	InfraHost.page.native,
	InfraContainers.page.native,
	InfraContainer.page.native,
	InfraKubernetesPods.page.native,
	InfraKubernetesPod.page.native,
	InfraKubernetesNodes.page.native,
	InfraKubernetesNode.page.native,
	InfraKubernetesWorkloads.page.native,
	InfraKubernetesWorkload.page.native,
	InfraKubernetesService.page.native,
	InfraOverview.page.native,
	InfraRailway.page.native,
	InfraRailwayService.page.native,
	InfraVercel.page.native,
	InfraVercelProject.page.native,
	InfraSupabase.page.native,
	InfraSupabaseProject.page.native,
	InfraPlanetscale.page.native,
	InfraPlanetscaleDatabase.page.native,
	InfraAws.page.native,
	InfraAwsResource.page.native,
	InfraGcp.page.native,
	InfraGcpWorkload.page.native,
	InfraCloudflare.page.native,
	InfraCloudflareWorker.page.native,
	InfraCloudflareZone.page.native,
	DashboardsList.page.native,
	DashboardView.page.native,
	DashboardTemplates.page.native,
	DashboardWidget.page.native,
	CodeReviewAnalytics.page.native,
	CodeReviewIssues.page.native,
	CodeReviewPullRequests.page.native,
	CodeReviewTeam.page.native,
	CodeReviewSettings.page.native,
	CodeReviewCi.page.native,
	SecurityTabs.page.native,
	SecurityTelemetry.page.native,
	SecurityCloud.page.native,
	SecurityDevices.page.native,
	SecurityFindings.page.native,
	SecurityCompliance.page.native,
	SecurityDependencies.page.native,
	SecurityRepoScan.secretsPage.native,
	SecurityRepoScan.iacPage.native,
	SecurityAuditLog.page.native,
	SecurityDetections.page.native,
	SecurityDetectionNew.page.native,
	SecurityRun.page.native,
	SecurityFinding.page.native,
	AgentSessionsNative.agentSessionsPage.native,
	AgentSessionsNative.toolsPage.native,
	AgentSessionsNative.evalsPage.native,
	AgentSessionsNative.evaluatorPage.native,
	McpNative.serversPage.native,
	McpNative.serverPage.native,
	McpNative.toolPage.native,
	McpNative.sessionsPage.native,
	McpNative.sessionPage.native,
	DeploymentsNative.page.native,
	AgentSessionsNative.toolPage.native,
	AgentSessionsNative.sessionPage.native,
	Integrations.page.native,
	Recommendation.page.native,
	AnomalyDetail.page.native,
	InvestigationsList.page.native,
	InvestigationDetail.page.native,
	Settings.page.native,
	IngestRuleEditor.page.native,
	BillingAiCredits.page.native,
	RoleEditor.page.native,
	McpPage.page.native,
	SourcesList.page.native,
	SourcesNew.page.native,
	SourceDetail.page.native,
	Account.page.native,
	Replays.listPage.native,
	Replays.detailPage.native,
	Users.listPage.native,
	Users.detailPage.native,
	Share.page.native,
	Analytics.page.native,
	ProductAnalytics.page.native,
	Cost.page.native,
	CostBudgets.page.native,
	CostBudgetNew.page.native,
]
