import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { EmailSender } from "@maple/backend/platform/bindings"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { SandboxClient } from "@maple/backend/services/sandbox/client"
import { CloudflareRepoSandboxLive } from "@maple/backend/services/sandbox/CloudflareRepoSandbox"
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
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { OnCallSchedulesService } from "@maple/backend/services/alerts/OnCallSchedulesService"
import { AlertSilencesService } from "@maple/backend/services/alerts/AlertSilencesService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend/services/errors/ErrorIssueReadModelsService"
import { UsersReadService } from "@maple/backend/services/users/UsersReadService"
import { AiEvaluationReadService } from "@maple/backend/services/ai-evaluations/AiEvaluationReadService"
import { AiSessionReadService } from "@maple/backend/services/ai-sessions/AiSessionReadService"
import { McpReadService } from "@maple/backend/services/mcp/McpReadService"
import { ErrorGroupingService } from "@maple/backend/services/errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend/services/errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend/services/errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { IssueFixVerificationService } from "@maple/backend/services/errors/IssueFixVerificationService"
import { RecommendationIssueService } from "@maple/backend/services/errors/RecommendationIssueService"
import { SetupAuditService } from "@maple/backend/services/org/SetupAuditService"
import { IngestSetupService } from "@maple/backend/services/onboarding/IngestSetupService"
import { OnboardingAgentRunService } from "@maple/backend/services/onboarding/OnboardingAgentRunService"
import { RailwayMetricsService } from "@maple/backend/services/integrations/RailwayMetricsService"
import { ScrapeTargetsService } from "@maple/backend/services/integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend/services/integrations/ScrapeTargetRuntimeService"
import { SearchConsoleService } from "@maple/backend/services/integrations/SearchConsoleService"
import { UptimeMonitorsService } from "@maple/backend/services/uptime/UptimeMonitorsService"
import { SlosService } from "@maple/backend/services/slos/SlosService"
import { IngestRuleService } from "@maple/backend/services/org/IngestRuleService"
import { ProbeService } from "@maple/backend/services/org/ProbeService"
import { StatusPagesService } from "@maple/backend/services/status-pages/StatusPagesService"
import { StatusPageSnapshotBuilder } from "@maple/backend/services/status-pages/StatusPageSnapshotBuilder"
import { StatusPageCustomDomainsService } from "@maple/backend/services/status-pages/StatusPageCustomDomainsService"
import { VcsCommitService } from "@maple/backend/services/integrations/vcs/VcsCommitService"
import { IntegrationInventoryService } from "@maple/backend/services/integrations/IntegrationInventoryService"
import { SourcesService } from "@maple/backend/services/org/SourcesService"
import { AgentFeedbackService } from "@maple/backend/services/feedback/AgentFeedbackService"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { PromqlQueryService } from "@maple/backend/services/promql/PromqlQueryService"
import { RetentionService } from "@maple/backend/services/retention/RetentionService"
import { SecurityAuditRunReader } from "@maple/backend/services/security-audit/SecurityAuditRunReader"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import { SecurityFindingsService } from "@maple/backend/services/security/SecurityFindingsService"
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { RepoSandboxService } from "@maple/backend/services/sandbox/RepoSandboxService"
import { VcsSourceService } from "@maple/backend/services/integrations/vcs/VcsSourceService"
import { VercelIntegrationService } from "@maple/backend/services/integrations/VercelIntegrationService"
import { FetchHttpClient } from "effect/http"
import { Layer } from "effect"
import type { ExternalDataSourceService } from "@maple/backend/services/data-sources/ExternalDataSourceService"
import type { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import type { CurrentMcpTenant } from "../tenant"

/**
 * The application services MCP tool handlers run on, built once per executor. Finite on purpose:
 * a tool with a new dependency compiles only once its layer is added here.
 */
export const McpRuntimeServicesLive = Layer.mergeAll(
	AgentFeedbackService.layer,
	AlertDestinationsService.layer,
	AlertReadModelsService.layer,
	AlertIncidentAckService.layer,
	AlertIncidentResolver.layer,
	AlertIncidentPagesService.layer,
	AlertRulesService.layer,
	EscalationChainsService.layer,
	AlertFlowsService.layer,
	AlertFlowBacktestService.layer,
	AlertMaintenanceWindowsService.layer,
	OnCallSchedulesService.layer,
	AlertSilencesService.layer,
	AlertsService.layer,
	AuditLogService.layer,
	DashboardPersistenceService.layer,
	DeploymentsService.layer,
	ErrorActorsService.layer,
	ErrorIssueReadModelsService.layer,
	ErrorIssueWorkflowService.layer,
	ErrorIssueMergeService.layer,
	ErrorGroupingService.layer,
	ErrorPolicyService.layer,
	ErrorsService.layer,
	IngestSetupService.layer,
	IntegrationInventoryService.layer,
	SourcesService.layer,
	InvestigationService.layer,
	IssueFixVerificationService.layer,
	OnboardingAgentRunService.layer,
	QueryEngineService.layer,
	PromqlQueryService.layer,
	RailwayMetricsService.layer,
	RecommendationIssueService.layer,
	RepoSandboxService.layer,
	// The same layer `WarehouseQueryService.layer` provides itself, so both share one horizon cache.
	RetentionService.layer,
	ScrapeTargetsService.layer,
	ScrapeTargetRuntimeService.layer,
	SearchConsoleService.layer,
	SecurityAuditRunReader.layer,
	// The ai Worker has no `VcsSyncQueueProducer`: dependencies read through the reader alone.
	SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
	SetupAuditService.layer,
	SlosService.layer,
	StatusPageCustomDomainsService.layer,
	StatusPageSnapshotBuilder.layer,
	StatusPagesService.layer,
	UptimeMonitorsService.layer,
	UsersReadService.layer,
	AiSessionReadService.layer,
	AiEvaluationReadService.layer,
	McpReadService.layer,
	IngestRuleService.layer,
	ProbeService.layer,
	VcsCommitService.layer,
	VcsSourceService.layer,
	VercelIntegrationService.layer,
	WarehouseQueryService.layer,
).pipe(
	Layer.provide(
		CloudflareRepoSandboxLive.pipe(
			Layer.provide(Layer.mergeAll(VcsSourceService.layer, SandboxClient.layer)),
		),
	),
	Layer.provide(FetchHttpClient.layer),
	// maple-ai binds no `send_email`: the alert services' email is off here.
	Layer.provide(EmailSender.none),
)

/**
 * Every application service a tool handler may use once its request tenant is supplied: the
 * layer above, plus the two the executor's caller provides (`runtime/mcp-tool-graph.ts`).
 */
export type McpToolRuntimeRequirements =
	| Layer.Success<typeof McpRuntimeServicesLive>
	| ExternalDataSourceService
	| OrganizationFeatureFlagsService

/** Every service a raw registered MCP handler may require. */
export type McpToolRequirements = CurrentMcpTenant | McpToolRuntimeRequirements
