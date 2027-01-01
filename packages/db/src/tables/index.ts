import type { ColumnDefs, PgSchemaTable } from "@maple-dev/effect-orm/postgres"
import { AgentFeedback } from "./agent-feedback"
import { AiTriageSettings } from "./ai-triage"
import {
	AlertDestinations,
	AlertRules,
	AlertRuleClaims,
	AlertRuleStates,
	AlertIncidents,
	AlertIncidentEvents,
	AlertDeliveryEvents,
	AlertDeliverySends,
	AlertLinearIssues,
	AlertSilences,
	AlertMaintenanceWindows,
} from "./alerts"
import { AnomalyDetectorSettings, AnomalyDetectorStates, AnomalyIncidents } from "./anomalies"
import { ApiKeys } from "./api-keys"
import { OrgBillingLinks, OrgDeletionReservations } from "./billing-links"
import { CancellationReviews } from "./cancellation-reviews"
import { ChatIdentities } from "./chat-identities"
import { ChatWorkspaces } from "./chat-workspaces"
import { CliDeviceAuthorizations } from "./cli-device-authorizations"
import { CloudflareAnalyticsState } from "./cloudflare-analytics-state"
import { CloudflareFeatureSettings } from "./cloudflare-feature-settings"
import { CloudflareHyperdriveConfigs } from "./cloudflare-hyperdrive-configs"
import { CloudflareLogpushConnectors } from "./cloudflare-logpush-connectors"
import { CloudflareZoneSettings } from "./cloudflare-zone-settings"
import { DashboardShares } from "./dashboard-shares"
import { Dashboards, DashboardVersions } from "./dashboards"
import { DeviceCredentials, DeviceProofReplays } from "./device-credentials"
import { AiEvaluationRuns } from "./ai-evaluation-runs"
import { DigestSubscriptions } from "./digest"
import {
	Actors,
	ErrorIssues,
	ErrorFingerprintCandidates,
	ErrorGroupingKeys,
	ErrorGroupingConfigs,
	ErrorIssueFingerprints,
	ErrorIssueEvents,
	ErrorIssueStates,
	ErrorIncidents,
	ErrorNotificationPolicies,
	ErrorTickStates,
	ErrorNotificationDeliveries,
	ErrorIssuePullRequests,
	ErrorIssueVerifications,
} from "./errors"
import { IssueEscalationPolicies, IssueEscalations } from "./escalations"
import { AlertEscalationRuns, AlertMemberNotifications, EscalationChains } from "./escalation-chains"
import {
	AlertFlowActivities,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertFlows,
	AlertFlowVersions,
} from "./alert-flows"
import { OnCallOverrides, OnCallSchedules } from "./oncall-schedules"
import { AwsConnections } from "./aws-connections"
import { CloudSecurityFindings, CloudSecurityServiceStates } from "./cloud-security"
import { CostSources } from "./cost-sources"
import { CostServiceLinks } from "./cost-service-links"
import { GcpConnectors } from "./gcp-connectors"
import { GcpCostExports } from "./gcp-cost-exports"
import { GcpResources } from "./gcp-resources"
import { Investigations } from "./investigations"
import { LinearFeatureSettings } from "./linear-feature-settings"
import { LiveActivities } from "./live-activities"
import { McpOAuthClients, McpOAuthAuthorizations, McpOAuthRefreshTokens } from "./mcp-oauth"
import {
	MigrationActivity,
	MigrationAgents,
	MigrationDays,
	MigrationFiles,
	MigrationItems,
	MigrationProblems,
	MigrationPullRequests,
	MigrationServices,
	MigrationTools,
	Migrations,
} from "./migrations"
import { MobileDevices } from "./mobile-devices"
import { OAuthConnections, OAuthAuthStates } from "./oauth-connections"
import { OrgOnboardingState } from "./onboarding"
import { OnboardingAgentRuns } from "./onboarding-agent-runs"
import { OrgClickHouseSchemaApplyRuns } from "./org-clickhouse-schema-apply-runs"
import { OrgClickHouseSettings } from "./org-clickhouse-settings"
import { OrgIngestAttributeMappings } from "./org-ingest-attribute-mappings"
import { ProbeRevisions, ProbeReports } from "./probes"
import { OrgIngestRules, OrgIngestRuleSettings, OrgIngestRuleStats } from "./org-ingest-rules"
import { OrgIngestKeys } from "./org-ingest-keys"
import { OrgIngestSamplingPolicies } from "./org-ingest-sampling-policies"
import { OrgRetentionPolicies } from "./org-retention-policies"
import { IngestStorageLedger } from "./ingest-storage-ledger"
import { StorageBillingRuns } from "./storage-billing-runs"
import { Sources } from "./sources"
import { ExternalDataSources, ExternalDataSourceCatalogEntries } from "./external-data-sources"
import { OrgRecommendationIssues } from "./org-recommendation-issues"
import { PlanetscaleConnections } from "./planetscale-connections"
import {
	PlanetscalePollState,
	PlanetscaleDatabases,
	PlanetscaleEvents,
	PlanetscaleIssueReceipts,
} from "./planetscale-inventory"
import { CostConnections } from "./cost-connections"
import { AdClickErasures, AdConversions } from "./ad-conversions"
import { CookielessSalts, CookielessVisits } from "./cookieless-visitors"
import { FeatureRequests } from "./feature-requests"
import { DevicePolicyFindings, DeviceVulnerabilityFindings } from "./device-findings"
import { FleetConnections } from "./fleet"
import { OrgErasures } from "./org-erasures"
import { OpenRouterCostConnections } from "./openrouter-cost-connections"
import { OrgOpenRouterKeys } from "./openrouter-keys"
import { OrgDirectoryGroups, OrgSsoConnections, OrgSsoDomains } from "./enterprise-sso"
import { RailwayConnections, RailwayEnvironments } from "./railway"
import { SavedViews } from "./saved-views"
import { ScrapeTargets, ScrapeTargetChecks } from "./scrape-targets"
import { SearchConsoleSites } from "./search-console-sites"
import { ServiceMapWorldEntities } from "./service-map-world"
import { SourceMapFiles } from "./source-maps"
import { Deployments } from "./deployments"
import {
	SecurityAuditEvents,
	SecurityAuditFindings,
	SecurityAuditOrgReservations,
	SecurityAuditOrgSettings,
	SecurityAuditRunFindings,
	SecurityAuditRuns,
	SecurityAuditTargets,
	SecurityAuditUnits,
} from "./security-audit"
import { SecurityFindingPolicies, SecurityFindingTracking } from "./security-findings"
import { DependencyFindings, DependencyScanMatches, DependencyScans } from "./dependency-scan"
import { RepoScanFindings, RepoScans } from "./repo-scan"
import { SupabaseConnections, SupabaseProjectInsights, SupabaseProjects } from "./supabase"
import { OrgSupportChannels } from "./support-channels"
import {
	StatusPageAutoIncidentOpenings,
	StatusPageComponentDaily,
	StatusPageComponents,
	StatusPageIncidentComponents,
	StatusPageCleanups,
	StatusPageCustomDomains,
	StatusPageIncidentUpdates,
	StatusPageIncidents,
	StatusPages,
} from "./status-pages"
import { UptimeMonitorDaily, UptimeMonitorStates, UptimeMonitors } from "./uptime"
import { Slos } from "./slos"
import {
	SmartAlertsSettings,
	SmartAlertsShadowDecisions,
	SmartAlertsShadowState,
} from "./smart-alerts-shadow"
import {
	VcsInstallations,
	VcsRepositories,
	VcsCommits,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	PrReviews,
	PrReviewFindings,
	PrReviewFindingEmbeddings,
	PrReviewMergeSteps,
	PrReviewReplies,
	PrReviewEdits,
	PrReviewSettings,
	VcsWebhookDeliveries,
} from "./vcs"
import { VercelConnections, VercelDeployments, VercelProjects } from "./vercel"

export * from "./agent-feedback"
export * from "./ai-triage"
export * from "./alerts"
export * from "./anomalies"
export * from "./api-keys"
export * from "./billing-links"
export * from "./cancellation-reviews"
export * from "./cloud-security"
export * from "./dependency-scan"
export * from "./repo-scan"
export * from "./chat-identities"
export * from "./chat-workspaces"
export * from "./cli-device-authorizations"
export * from "./cloudflare-analytics-state"
export * from "./cloudflare-hyperdrive-configs"
export * from "./cloudflare-logpush-connectors"
export * from "./cloudflare-feature-settings"
export * from "./cloudflare-zone-settings"
export * from "./dashboard-shares"
export * from "./dashboards"
export * from "./device-credentials"
export * from "./digest"
export * from "./ai-evaluation-runs"
export * from "./errors"
export * from "./external-data-sources"
export * from "./escalations"
export * from "./escalation-chains"
export * from "./alert-flows"
export * from "./oncall-schedules"
export * from "./aws-connections"
export * from "./cost-sources"
export * from "./cost-service-links"
export * from "./ad-conversions"
export * from "./cookieless-visitors"
export * from "./gcp-connectors"
export * from "./gcp-cost-exports"
export * from "./gcp-resources"
export * from "./investigations"
export * from "./linear-feature-settings"
export * from "./live-activities"
export * from "./mcp-oauth"
export * from "./migrations"
export * from "./mobile-devices"
export * from "./oauth-connections"
export * from "./onboarding"
export * from "./onboarding-agent-runs"
export * from "./org-clickhouse-schema-apply-runs"
export * from "./org-clickhouse-settings"
export * from "./org-ingest-attribute-mappings"
export * from "./probes"
export * from "./org-ingest-rules"
export * from "./org-ingest-keys"
export * from "./org-ingest-sampling-policies"
export * from "./org-retention-policies"
export * from "./ingest-storage-ledger"
export * from "./storage-billing-runs"
export * from "./org-recommendation-issues"
export * from "./planetscale-connections"
export * from "./planetscale-inventory"
export * from "./cost-connections"
export * from "./feature-requests"
export * from "./device-findings"
export * from "./fleet"
export * from "./org-erasures"
export * from "./openrouter-cost-connections"
export * from "./openrouter-keys"
export * from "./enterprise-sso"
export * from "./railway"
export * from "./saved-views"
export * from "./scrape-targets"
export * from "./search-console-sites"
export * from "./security-audit"
export * from "./security-findings"
export * from "./service-map-world"
export * from "./source-maps"
export * from "./deployments"
export * from "./sources"
export * from "./status-pages"
export * from "./supabase"
export * from "./support-channels"
export * from "./uptime"
export * from "./slos"
export * from "./smart-alerts-shadow"
export * from "./vcs"
export * from "./vercel"

/** Every table the application database has, for schema checks and DDL. */
export const allTables: ReadonlyArray<PgSchemaTable<string, ColumnDefs>> = [
	AgentFeedback,
	AiTriageSettings,
	AlertDestinations,
	AlertRules,
	AlertRuleClaims,
	AlertRuleStates,
	AlertIncidents,
	AlertIncidentEvents,
	AlertDeliveryEvents,
	AlertDeliverySends,
	AlertLinearIssues,
	AlertSilences,
	AlertMaintenanceWindows,
	AnomalyDetectorSettings,
	AnomalyDetectorStates,
	AnomalyIncidents,
	ApiKeys,
	CancellationReviews,
	ChatIdentities,
	ChatWorkspaces,
	CliDeviceAuthorizations,
	CloudflareAnalyticsState,
	CloudflareFeatureSettings,
	CloudflareHyperdriveConfigs,
	CloudflareLogpushConnectors,
	CloudflareZoneSettings,
	DashboardShares,
	Dashboards,
	DashboardVersions,
	DeviceCredentials,
	DeviceProofReplays,
	DigestSubscriptions,
	AiEvaluationRuns,
	Actors,
	ErrorIssues,
	ErrorFingerprintCandidates,
	ErrorGroupingKeys,
	ErrorGroupingConfigs,
	ErrorIssueFingerprints,
	ErrorIssueEvents,
	ErrorIssueStates,
	ErrorIncidents,
	ErrorNotificationPolicies,
	ErrorTickStates,
	ErrorNotificationDeliveries,
	ErrorIssuePullRequests,
	ErrorIssueVerifications,
	IssueEscalationPolicies,
	IssueEscalations,
	EscalationChains,
	AlertEscalationRuns,
	AlertFlows,
	AlertFlowVersions,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertFlowActivities,
	AlertFlowDeferreds,
	AlertMemberNotifications,
	OnCallSchedules,
	OnCallOverrides,
	GcpConnectors,
	GcpCostExports,
	GcpResources,
	AwsConnections,
	CloudSecurityFindings,
	CloudSecurityServiceStates,
	CostSources,
	CostServiceLinks,
	Investigations,
	LinearFeatureSettings,
	LiveActivities,
	McpOAuthClients,
	McpOAuthAuthorizations,
	McpOAuthRefreshTokens,
	MigrationActivity,
	MigrationAgents,
	MigrationDays,
	MigrationFiles,
	MigrationItems,
	MigrationProblems,
	MigrationPullRequests,
	MigrationServices,
	MigrationTools,
	Migrations,
	MobileDevices,
	OAuthConnections,
	OAuthAuthStates,
	OrgOnboardingState,
	OnboardingAgentRuns,
	OrgClickHouseSchemaApplyRuns,
	OrgClickHouseSettings,
	OrgIngestAttributeMappings,
	ProbeRevisions,
	ProbeReports,
	OrgIngestRules,
	OrgIngestRuleSettings,
	OrgIngestRuleStats,
	OrgIngestKeys,
	OrgIngestSamplingPolicies,
	OrgRetentionPolicies,
	IngestStorageLedger,
	StorageBillingRuns,
	OpenRouterCostConnections,
	CostConnections,
	AdConversions,
	AdClickErasures,
	CookielessSalts,
	CookielessVisits,
	FeatureRequests,
	OrgErasures,
	OrgOpenRouterKeys,
	OrgSsoDomains,
	OrgSsoConnections,
	OrgDirectoryGroups,
	OrgBillingLinks,
	OrgDeletionReservations,
	Sources,
	ExternalDataSources,
	ExternalDataSourceCatalogEntries,
	OrgRecommendationIssues,
	PlanetscaleConnections,
	PlanetscalePollState,
	PlanetscaleDatabases,
	PlanetscaleEvents,
	PlanetscaleIssueReceipts,
	FleetConnections,
	DevicePolicyFindings,
	DeviceVulnerabilityFindings,
	RailwayConnections,
	RailwayEnvironments,
	SavedViews,
	ScrapeTargets,
	ServiceMapWorldEntities,
	ScrapeTargetChecks,
	SearchConsoleSites,
	SourceMapFiles,
	Deployments,
	SecurityAuditTargets,
	SecurityAuditRuns,
	SecurityAuditUnits,
	SecurityAuditRunFindings,
	SecurityAuditFindings,
	SecurityAuditEvents,
	SecurityAuditOrgReservations,
	SecurityAuditOrgSettings,
	SecurityFindingTracking,
	SecurityFindingPolicies,
	DependencyScans,
	DependencyScanMatches,
	DependencyFindings,
	RepoScans,
	RepoScanFindings,
	SupabaseConnections,
	SupabaseProjects,
	SupabaseProjectInsights,
	OrgSupportChannels,
	UptimeMonitors,
	UptimeMonitorStates,
	UptimeMonitorDaily,
	Slos,
	SmartAlertsShadowState,
	SmartAlertsShadowDecisions,
	SmartAlertsSettings,
	StatusPages,
	StatusPageComponents,
	StatusPageAutoIncidentOpenings,
	StatusPageComponentDaily,
	StatusPageIncidents,
	StatusPageIncidentUpdates,
	StatusPageIncidentComponents,
	StatusPageCleanups,
	StatusPageCustomDomains,
	VcsInstallations,
	VcsRepositories,
	VcsCommits,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	PrReviews,
	PrReviewFindings,
	PrReviewFindingEmbeddings,
	PrReviewMergeSteps,
	PrReviewReplies,
	PrReviewEdits,
	PrReviewSettings,
	VcsWebhookDeliveries,
	VercelConnections,
	VercelProjects,
	VercelDeployments,
]
