import { ProbeService } from "@maple/backend-core/org/ProbeService"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { EmailSender } from "@maple/backend-platform/bindings"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { SandboxClient } from "@maple/backend-security/sandbox/client"
import { CloudflareRepoSandboxLive } from "@maple/backend-security/sandbox/CloudflareRepoSandbox"
import { CostBudgetSourceLive } from "@maple/backend-cost/CostBudgetSource"
import { IntegrationCostLifecycleLive } from "@maple/backend-cost/IntegrationCostLifecycleLive"
import { InvestigationAlertHooksLive } from "@maple/backend-alerting/InvestigationAlertHooksLive"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertIncidentAckService } from "@maple/backend-alerting/AlertIncidentAckService"
import { AlertIncidentResolver } from "@maple/backend-alerting/AlertIncidentResolver"
import { AlertIncidentPagesService } from "@maple/backend-alerting/AlertIncidentPagesService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { EscalationChainsService } from "@maple/backend-alerting/EscalationChainsService"
import { AlertFlowsService } from "@maple/backend-alerting/AlertFlowsService"
import { AlertFlowBacktestService } from "@maple/backend-alerting/AlertFlowBacktestService"
import { AlertMaintenanceWindowsService } from "@maple/backend-alerting/AlertMaintenanceWindowsService"
import { OnCallSchedulesService } from "@maple/backend-alerting/OnCallSchedulesService"
import { AlertSilencesService } from "@maple/backend-alerting/AlertSilencesService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { UsersReadService } from "@maple/backend-observability/users/UsersReadService"
import { AiEvaluationReadService } from "@maple/backend-observability/ai-evaluations/AiEvaluationReadService"
import { AiSessionReadService } from "@maple/backend-observability/ai-sessions/AiSessionReadService"
import { McpReadService } from "@maple/backend-observability/mcp/McpReadService"
import { ErrorGroupingService } from "@maple/backend-errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { IssueFixVerificationService } from "@maple/backend-errors/IssueFixVerificationService"
import { RecommendationIssueService } from "@maple/backend-errors/RecommendationIssueService"
import { SetupAuditService } from "@maple/backend-lifecycle/SetupAuditService"
import { IngestSetupService } from "@maple/backend-core/onboarding/IngestSetupService"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { OnboardingAgentRunService } from "@maple/backend-core/onboarding/OnboardingAgentRunService"
import { RailwayMetricsService } from "@maple/backend-integrations/RailwayMetricsService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import { SearchConsoleService } from "@maple/backend-integrations/SearchConsoleService"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { IngestRuleService } from "@maple/backend-core/org/IngestRuleService"
import { StatusPagesService } from "@maple/backend-alerting/status-pages/StatusPagesService"
import { StatusPageSnapshotBuilder } from "@maple/backend-alerting/status-pages/StatusPageSnapshotBuilder"
import { StatusPageCustomDomainsService } from "@maple/backend-alerting/status-pages/StatusPageCustomDomainsService"
import { VcsCommitService } from "@maple/backend-vcs/VcsCommitService"
import { IntegrationInventoryService } from "@maple/backend-integrations/IntegrationInventoryService"
import { SourcesService } from "@maple/backend-core/org/SourcesService"
import { AgentFeedbackService } from "@maple/backend-observability/feedback/AgentFeedbackService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { SecurityAuditRunReader } from "@maple/backend-security/security-audit/SecurityAuditRunReader"
import { DependencyScanReader } from "@maple/backend-security/dependency-scan/DependencyScanService"
import { SecurityFindingsService } from "@maple/backend-security/security/SecurityFindingsService"
import { DeploymentsService } from "@maple/backend-observability/deployments/DeploymentsService"
import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { FetchHttpClient } from "effect/http"
import { Layer } from "effect"
import type { ExternalDataSourceService } from "@maple/backend-integrations/data-sources/ExternalDataSourceService"
import type { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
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
	MigrationService.layer,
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
		Layer.mergeAll(
			CloudflareRepoSandboxLive.pipe(
				Layer.provide(Layer.mergeAll(VcsSourceService.layer, SandboxClient.layer)),
			),
			CostBudgetSourceLive,
			IntegrationCostLifecycleLive,
			InvestigationAlertHooksLive,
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
