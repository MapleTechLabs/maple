import { RuntimeAdvisoryCatalog } from "@maple/backend/services/security/RuntimeAdvisoryCatalog"
import {
	DependencyScanReader,
	DependencyScanService,
} from "@maple/backend/services/dependency-scan/DependencyScanService"
import { RepoScanService } from "@maple/backend/services/repo-scan/RepoScanService"
import { SecurityFindingsService } from "@maple/backend/services/security/SecurityFindingsService"
import { SecurityProductAccess } from "@maple/backend/services/security/SecurityProductAccess"
import { SecurityFindingTicketService } from "@maple/backend/services/security/SecurityFindingTicketService"
import { RuntimeReleaseCatalog } from "@maple/backend/services/security/RuntimeReleaseCatalog"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { Layer } from "effect"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"

import { Env } from "@maple/backend/platform/Env"
import {
	ApnsPrivateKey,
	AutumnWebhookSecret,
	ClerkWebhookSecret,
	CloudflareOAuthClientSecret,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	GoogleAdsConversionsPassword,
	LinearOAuthClientSecret,
	PlanetScaleOAuthClientSecret,
	PreviewSigninKey,
	ProductEventsIngestKey,
	ScraperInternalToken,
	SearchConsoleClientSecret,
	StatusDomainsApiToken,
	StripeSecretKey,
	SupabaseOAuthClientSecret,
	SupportSlackBotToken,
} from "@maple/infra/secrets"
import { AlertsService } from "@maple/backend/services/alerts/AlertsService"
import { AlertDestinationsService } from "@maple/backend/services/alerts/AlertDestinationsService"
import { AlertReadModelsService } from "@maple/backend/services/alerts/AlertReadModelsService"
import { AlertIncidentAckService } from "@maple/backend/services/alerts/AlertIncidentAckService"
import { AlertIncidentResolver } from "@maple/backend/services/alerts/AlertIncidentResolver"
import { AlertIncidentPagesService } from "@maple/backend/services/alerts/AlertIncidentPagesService"
import { AlertRulesService } from "@maple/backend/services/alerts/AlertRulesService"
import { EscalationChainsService } from "@maple/backend/services/alerts/EscalationChainsService"
import { AlertFlowsService } from "@maple/backend/services/alerts/AlertFlowsService"
import { AlertFlowBacktestService } from "@maple/backend/services/alerts/AlertFlowBacktestService"
import { OnCallSchedulesService } from "@maple/backend/services/alerts/OnCallSchedulesService"
import { AlertSilencesService } from "@maple/backend/services/alerts/AlertSilencesService"
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { AnomalyDetectionService } from "@maple/backend/services/alerts/AnomalyDetectionService"
import { SmartAlertsNotifier } from "@maple/backend/services/alerts/SmartAlertsNotifier"
import { SmartAlertsShadowService } from "@maple/backend/services/alerts/SmartAlertsShadowService"

import { PlanetScaleOAuthService } from "@maple/backend/services/auth/PlanetScaleOAuthService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { CliDeviceAuthService } from "@maple/backend/services/auth/CliDeviceAuthService"
import { CloudflareOAuthService } from "@maple/backend/services/auth/CloudflareOAuthService"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import { GoogleOAuthService } from "@maple/backend/services/auth/GoogleOAuthService"
import { SearchConsoleService } from "@maple/backend/services/integrations/SearchConsoleService"
import { SearchConsoleImportService } from "@maple/backend/services/integrations/SearchConsoleImportService"
import { McpConnectionsService } from "@maple/backend/services/auth/McpConnectionsService"
import { McpOAuthService } from "@maple/backend/services/auth/McpOAuthService"
import { PreviewSignInService } from "@maple/backend/services/auth/PreviewSignInService"
import { SelfHostedLoginRateLimiter } from "@maple/backend/services/auth/SelfHostedLoginRateLimiter"

import { DailySpendService } from "@maple/backend/services/billing/DailySpendService"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { BillingOrgService } from "@maple/backend/services/billing/BillingOrgService"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { StripeClient } from "@maple/backend/services/billing/stripe-http"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { DashboardWidgetDataService } from "@maple/backend/services/dashboards/DashboardWidgetDataService"
import { DigestService } from "@maple/backend/services/digest/DigestService"
import { WebAnalyticsDigestService } from "@maple/backend/services/digest/WebAnalyticsDigestService"
import { AiTriageService } from "@maple/backend/services/errors/AiTriageService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend/services/errors/ErrorIssueReadModelsService"
import { ErrorGroupingService } from "@maple/backend/services/errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend/services/errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend/services/errors/ErrorIssueWorkflowService"
import { IssueFixVerificationService } from "@maple/backend/services/errors/IssueFixVerificationService"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"
import { IncidentClassifier } from "@maple/backend/services/errors/IncidentClassifier"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { RecommendationIssueService } from "@maple/backend/services/errors/RecommendationIssueService"
import { CloudflareAnalyticsService } from "@maple/backend/services/integrations/CloudflareAnalyticsService"
import { AwsConnectionService } from "@maple/backend/services/integrations/AwsConnectionService"
import { AwsIngestService } from "@maple/backend/services/integrations/AwsIngestService"
import { GcpConnectorService } from "@maple/backend/services/integrations/GcpConnectorService"
import { ExternalDataSourceServiceLive } from "@maple/backend/services/data-sources/ExternalDataSourceService"
import { PlanetScaleConnectionService } from "@maple/backend/services/integrations/PlanetScaleConnectionService"
import { PlanetScaleDiscoveryService } from "@maple/backend/services/integrations/PlanetScaleDiscoveryService"
import { PlanetScaleService } from "@maple/backend/services/integrations/PlanetScaleService"
import { PlanetScaleWebhookService } from "@maple/backend/services/integrations/PlanetScaleWebhookService"
import { FleetConnectionService } from "@maple/backend/services/integrations/FleetConnectionService"
import { DeviceSecurityService } from "@maple/backend/services/device-security/DeviceSecurityService"
import { ComplianceService } from "@maple/backend/services/compliance/ComplianceService"
import { RailwayMetricsService } from "@maple/backend/services/integrations/RailwayMetricsService"
import { VercelIntegrationService } from "@maple/backend/services/integrations/VercelIntegrationService"
import { SupabaseConnectionService } from "@maple/backend/services/integrations/SupabaseConnectionService"
import { SupabaseInsightsService } from "@maple/backend/services/integrations/SupabaseInsightsService"
import { SupabaseLogsService } from "@maple/backend/services/integrations/SupabaseLogsService"
import { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
import { AnthropicCostConnectionService } from "@maple/backend/services/cost/AnthropicCostConnectionService"
import { FeatureRequestService } from "@maple/backend/services/feature-requests/FeatureRequestService"
import { CloudflareCostConnectionService } from "@maple/backend/services/cost/CloudflareCostConnectionService"
import { OpenAiCostConnectionService } from "@maple/backend/services/cost/OpenAiCostConnectionService"
import { MorphCostConnectionService } from "@maple/backend/services/cost/MorphCostConnectionService"
import { GithubCostSourceService } from "@maple/backend/services/cost/GithubCostSourceService"
import { OpenRouterCostConnectionService } from "@maple/backend/services/cost/OpenRouterCostConnectionService"
import { CostBudgetsService } from "@maple/backend/services/cost/CostBudgetsService"
import { CostServiceLinksService } from "@maple/backend/services/cost/CostServiceLinksService"
import { PlanetScaleCostSourceService } from "@maple/backend/services/cost/PlanetScaleCostSourceService"
import { VercelCostSourceService } from "@maple/backend/services/cost/VercelCostSourceService"
import { GcpCostSourceService } from "@maple/backend/services/cost/GcpCostSourceService"
import { OrgOpenRouterKeyService } from "@maple/backend/services/org/OrgOpenRouterKeyService"
import { EnterpriseSsoService } from "@maple/backend/services/org/enterprise-sso/EnterpriseSsoService"
import { ServiceMapWorldService } from "@maple/backend/services/service-map/ServiceMapWorldService"
import { ScrapeTargetsService } from "@maple/backend/services/integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend/services/integrations/ScrapeTargetRuntimeService"
import { UptimeMonitorsService } from "@maple/backend/services/uptime/UptimeMonitorsService"
import { SlosService } from "@maple/backend/services/slos/SlosService"
import { StatusPagesService } from "@maple/backend/services/status-pages/StatusPagesService"
import { StatusPageCustomDomainsService } from "@maple/backend/services/status-pages/StatusPageCustomDomainsService"
import { StatusPagePublisher } from "@maple/backend/services/status-pages/StatusPagePublisher"
import { StatusPageSnapshotBuilder } from "@maple/backend/services/status-pages/StatusPageSnapshotBuilder"
import { ChatWorkspaceService } from "@maple/backend/services/integrations/ChatWorkspaceService"
import { PlanetScaleWebhookQueue } from "@maple/backend/services/integrations/planetscale/PlanetScaleWebhookQueue"
import { CancellationReviewQueue } from "@maple/backend/services/cancellation-review/CancellationReviewQueue"
import { VcsCommitService } from "@maple/backend/services/integrations/vcs/VcsCommitService"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { VcsWebhookDedupeService } from "@maple/backend/services/integrations/vcs/VcsWebhookDedupeService"
import { GithubConnectService } from "@maple/backend/services/integrations/vcs/vendor/github/GithubConnectService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { DemoService } from "@maple/backend/services/org/DemoService"
import { IngestAttributeMappingService } from "@maple/backend/services/org/IngestAttributeMappingService"
import { SourceMapService } from "@maple/backend/services/sourcemaps/SourceMapService"
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { StackSymbolicator } from "@maple/backend/services/sourcemaps/StackSymbolicator"
import { IngestRuleService } from "@maple/backend/services/org/IngestRuleService"
import { ProbeService } from "@maple/backend/services/org/ProbeService"
import { RetentionService } from "@maple/backend/services/retention/RetentionService"
import { IngestRulePreviewService } from "@maple/backend/services/org/IngestRulePreviewService"
import { OnboardingChecklistService } from "@maple/backend/services/org/OnboardingChecklistService"
import { OnboardingAgentRunService } from "@maple/backend/services/onboarding/OnboardingAgentRunService"
import { SupportChannelService } from "@maple/backend/services/support/SupportChannelService"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { SourcesService } from "@maple/backend/services/org/SourcesService"
import { SourceRemovalService } from "@maple/backend/services/integrations/SourceRemovalService"
import { SourceUsageService } from "@maple/backend/services/org/SourceUsageService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrganizationDeletionService } from "@maple/backend/services/org/OrganizationDeletionService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend/services/push/MobileDevicesService"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { AgentFeedbackService } from "@maple/backend/services/feedback/AgentFeedbackService"
import { SavedViewsService } from "@maple/backend/services/saved-views/SavedViewsService"
import { SetupAuditService } from "@maple/backend/services/org/SetupAuditService"
import { SignalPresenceService } from "@maple/backend/services/org/SignalPresenceService"
import { SessionReplayReadService } from "@maple/backend/services/session-replays/SessionReplayReadService"
import { UsersReadService } from "@maple/backend/services/users/UsersReadService"
import { McpReadService } from "@maple/backend/services/mcp/McpReadService"
import { AiEvaluationReadService } from "@maple/backend/services/ai-evaluations/AiEvaluationReadService"
import { SessionCheckScoresService } from "@maple/backend/services/ai-evaluations/SessionCheckScoresService"
import { AiSessionReadService } from "@maple/backend/services/ai-sessions/AiSessionReadService"
import { ProductEventsService } from "@maple/backend/services/product-events/ProductEventsService"

import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { CloudSecurityReadService } from "@maple/backend/services/cloud-security/CloudSecurityReadService"
import { SecurityAuditAccess } from "@maple/backend/services/security-audit/SecurityAuditAccess"
import { CloudSecurityEventsService } from "@maple/backend/services/cloud-security/CloudSecurityEventsService"
import { AwsEventsRateLimiter } from "@maple/backend/services/cloud-security/AwsEventsRateLimiter"
import { GcpSecurityEventsService } from "@maple/backend/services/cloud-security/GcpSecurityEventsService"
import { AuditDetectionsService } from "@maple/backend/services/audit-trail/AuditDetectionsService"
import { IntegrationInventoryService } from "@maple/backend/services/integrations/IntegrationInventoryService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { PromqlQueryService } from "@maple/backend/services/promql/PromqlQueryService"
import { TelemetryReadService } from "@maple/backend/services/warehouse/TelemetryReadService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend/services/org/OrgClickHouseRuntimeConfig"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { VcsSourceService } from "@maple/backend/services/integrations/vcs/VcsSourceService"
import { CiAnalyticsService } from "@maple/backend/services/pr-review/CiAnalyticsService"
import { CodeReviewTeamService } from "@maple/backend/services/pr-review/CodeReviewTeamService"
import { PrReviewAnalyticsService } from "@maple/backend/services/pr-review/PrReviewAnalyticsService"

/** The secrets the api's services and routes read, each bound to this Worker (`resources/env.ts`). */
const ApiSecretsLive = Layer.mergeAll(
	ApnsPrivateKey.layer,
	AutumnWebhookSecret.layer,
	ClerkWebhookSecret.layer,
	CloudflareOAuthClientSecret.layer,
	GithubAppClientSecret.layer,
	GithubAppPrivateKey.layer,
	GithubAppWebhookSecret.layer,
	GoogleAdsConversionsPassword.layer,
	LinearOAuthClientSecret.layer,
	PlanetScaleOAuthClientSecret.layer,
	PreviewSigninKey.layer,
	ProductEventsIngestKey.layer,
	ScraperInternalToken.layer,
	SearchConsoleClientSecret.layer,
	StatusDomainsApiToken.layer,
	StripeSecretKey.layer,
	SupabaseOAuthClientSecret.layer,
	SupportSlackBotToken.layer,
)

/**
 * Services the HTTP routes read, at group build or per request; each service owns its
 * implementation dependencies. A service only other services consume is theirs to provide.
 */
export const HttpServicesLive = Layer.mergeAll(
	VcsProviderRegistry.layer,
	OrgMembersService.layer,
	PlanetScaleDiscoveryService.layer,
	PlanetScaleOAuthService.layer,
	VcsSyncQueue.layer,
	VcsWebhookDedupeService.layer,
	AuthService.layer,
	ApiKeysService.layer,
	CliDeviceAuthService.layer,
	McpOAuthService.layer,
	McpConnectionsService.layer,
	PreviewSignInService.layer,
	SelfHostedLoginRateLimiter.layer,
	CloudflareOAuthService.layer,
	DashboardPersistenceService.layer,
	SharedDashboardService.layer,
	LinearOAuthService.layer,
	GoogleOAuthService.layer,
	SearchConsoleService.layer,
	SearchConsoleImportService.layer,
	OnboardingChecklistService.layer,
	OnboardingAgentRunService.layer,
	SupportChannelService.layer,
	OrgIngestKeysService.layer,
	SourcesService.layer,
	SourceUsageService.layer,
	OrgClickHouseRuntimeConfig.layer,
	OrgClickHouseSettingsService.layer,
	OrganizationService.layer,
	OrganizationDeletionService.layer,
	MobileDevicesService.layer,
	AgentFeedbackService.layer,
	SmartAlertsShadowService.layer,
	SmartAlertsNotifier.layer.pipe(Layer.provide(SmartAlertsShadowService.layer)),
	SavedViewsService.layer,
	LiveActivitiesService.layer,
	MobilePushService.layer,
	PlanetScaleWebhookQueue.layer,
	CancellationReviewQueue.layer,
	ScrapeTargetsService.layer,
	ScrapeTargetRuntimeService.layer,
	UptimeMonitorsService.layer,
	SlosService.layer,
	StatusPagesService.layer,
	// Custom domains: Cloudflare for SaaS hostnames, unavailable where its zone is not configured.
	StatusPageCustomDomainsService.layer,
	OrganizationFeatureFlagsService.layer,
	// Read-only: previews of unsaved pages.
	StatusPageSnapshotBuilder.layer,
	// Needs the `StatusPageStore` port, which only the deployed Worker binds.
	StatusPagePublisher.layer,
	PlanetScaleConnectionService.layer,
	PlanetScaleService.layer,
	PlanetScaleWebhookService.layer,
	IngestAttributeMappingService.layer,
	// Needs the `SourceMapBucket` port, which only the deployed Worker binds.
	SourceMapService.layer,
	DeploymentsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	IngestRuleService.layer,
	ProbeService.layer,
	RetentionService.layer,
	IngestRulePreviewService.layer,
	AutumnClient.layer,
	StripeClient.layer,
	DailySpendService.layer,
	BillingCustomerResolver.layer,
	BillingOrgService.layer,
	CloudflareAnalyticsService.layer,
	RailwayMetricsService.layer,
	FleetConnectionService.layer,
	DeviceSecurityService.layer,
	ComplianceService.layer,
	VercelIntegrationService.layer,
	SupabaseOAuthService.layer,
	SupabaseConnectionService.layer,
	SupabaseLogsService.layer,
	SupabaseInsightsService.layer,
	GcpConnectorService.layer,
	// External data sources with this deployment's drivers.
	ExternalDataSourceServiceLive,
	AwsConnectionService.layer,
	AwsIngestService.layer,
	OrgOpenRouterKeyService.layer,
	EnterpriseSsoService.layer,
	OpenRouterCostConnectionService.layer,
	CloudflareCostConnectionService.layer,
	AnthropicCostConnectionService.layer,
	FeatureRequestService.layer,
	OpenAiCostConnectionService.layer,
	MorphCostConnectionService.layer,
	GithubCostSourceService.layer,
	PlanetScaleCostSourceService.layer,
	VercelCostSourceService.layer,
	GcpCostSourceService.layer,
	CostBudgetsService.layer,
	CostServiceLinksService.layer,
	ServiceMapWorldService.layer,
	AuditLogService.layer,
	AuditTrailService.layer,
	CloudSecurityReadService.layer,
	SecurityAuditAccess.layer,
	CloudSecurityEventsService.layer,
	AwsEventsRateLimiter.layer,
	GcpSecurityEventsService.layer,
	AuditDetectionsService.layer,
	IntegrationInventoryService.layer,
	WarehouseQueryService.layer,
	QueryEngineService.layer,
	PromqlQueryService.layer,
	RuntimeReleaseCatalog.layer,
	RuntimeAdvisoryCatalog.layer,
	DependencyScanService.layer,
	RepoScanService.layer.pipe(Layer.provide(SecurityProductAccess.layer)),
	SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
	SecurityFindingTicketService.layer,
	TelemetryReadService.layer,
	DashboardWidgetDataService.layer,
	AlertDestinationsService.layer,
	AlertReadModelsService.layer,
	AlertIncidentAckService.layer,
	AlertIncidentResolver.layer,
	AlertIncidentPagesService.layer,
	AlertRulesService.layer,
	AlertSilencesService.layer,
	AlertMaintenanceWindowsService.layer,
	AlertsService.layer,
	EscalationChainsService.layer,
	AlertFlowsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	AlertFlowBacktestService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	OnCallSchedulesService.layer,
	AnomalyDetectionService.layer,
	AiTriageService.layer,
	InvestigationService.layer,
	ErrorActorsService.layer,
	ErrorIssueWorkflowService.layer,
	ErrorIssueMergeService.layer,
	// "Why grouped" shows the frames the key was computed from, source-mapped like the tick's.
	ErrorGroupingService.layer.pipe(Layer.provide(StackSymbolicator.layer)),
	ErrorPolicyService.layer,
	// Symbolicates the detail's latest stack through the org's source maps (needs `SourceMapReadBucket`).
	ErrorIssueReadModelsService.layer.pipe(Layer.provide(StackSymbolicator.layer)),
	ErrorsService.layer,
	// The investigation gate's classifier, for the alert path that opens
	// incidents from a request. Read optionally by `maybeEnqueueTriage`.
	IncidentClassifier.layer,
	IssueFixVerificationService.layer,
	RecommendationIssueService.layer,
	SetupAuditService.layer,
	SignalPresenceService.layer,
	SessionReplayReadService.layer,
	UsersReadService.layer,
	McpReadService.layer,
	AiSessionReadService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	AiEvaluationReadService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	SessionCheckScoresService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	DigestService.layer,
	WebAnalyticsDigestService.layer,
	DemoService.layer,
	GithubConnectService.layer,
	SourceRemovalService.layer,
	PrReviewAnalyticsService.layer,
	CiAnalyticsService.layer,
	CodeReviewTeamService.layer,
	VcsCommitService.layer,
	VcsSourceService.layer,
	ChatWorkspaceService.layer,
).pipe(
	// A platform service: onboarding and billing services emit through it.
	Layer.provideMerge(ProductEventsService.layer),
	Layer.provideMerge(Layer.mergeAll(Env.layer, ApiSecretsLive, EdgeCacheServiceLive)),
)
