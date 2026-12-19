// Every MCP tool runtime service a test does not exercise: unimplemented mocks that die when
// used, plus the real layers of the four services whose sync members a mock cannot stub.
import { Effect, Layer } from "effect"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { AgentFeedbackService } from "@maple/backend/services/feedback/AgentFeedbackService"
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
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend/services/errors/ErrorIssueReadModelsService"
import { ErrorGroupingService } from "@maple/backend/services/errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend/services/errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend/services/errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { IssueFixVerificationService } from "@maple/backend/services/errors/IssueFixVerificationService"
import { RecommendationIssueService } from "@maple/backend/services/errors/RecommendationIssueService"
import { IntegrationInventoryService } from "@maple/backend/services/integrations/IntegrationInventoryService"
import { SourcesService } from "@maple/backend/services/org/SourcesService"
import { ExternalDataSourceService } from "@maple/backend/services/data-sources/ExternalDataSourceService"
import { RailwayMetricsService } from "@maple/backend/services/integrations/RailwayMetricsService"
import { VercelIntegrationService } from "@maple/backend/services/integrations/VercelIntegrationService"
import { ScrapeTargetsService } from "@maple/backend/services/integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend/services/integrations/ScrapeTargetRuntimeService"
import { SearchConsoleService } from "@maple/backend/services/integrations/SearchConsoleService"
import { VcsCommitService } from "@maple/backend/services/integrations/vcs/VcsCommitService"
import { VcsSourceService } from "@maple/backend/services/integrations/vcs/VcsSourceService"
import { SetupAuditService } from "@maple/backend/services/org/SetupAuditService"
import { IngestSetupService } from "@maple/backend/services/onboarding/IngestSetupService"
import { OnboardingAgentRunService } from "@maple/backend/services/onboarding/OnboardingAgentRunService"
import { UptimeMonitorsService } from "@maple/backend/services/uptime/UptimeMonitorsService"
import { SlosService } from "@maple/backend/services/slos/SlosService"
import { UsersReadService } from "@maple/backend/services/users/UsersReadService"
import { AiSessionReadService } from "@maple/backend/services/ai-sessions/AiSessionReadService"
import { AiEvaluationReadService } from "@maple/backend/services/ai-evaluations/AiEvaluationReadService"
import { McpReadService } from "@maple/backend/services/mcp/McpReadService"
import { IngestRuleService } from "@maple/backend/services/org/IngestRuleService"
import { ProbeService } from "@maple/backend/services/org/ProbeService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { StatusPagesService } from "@maple/backend/services/status-pages/StatusPagesService"
import { StatusPageSnapshotBuilder } from "@maple/backend/services/status-pages/StatusPageSnapshotBuilder"
import { StatusPageCustomDomainsService } from "@maple/backend/services/status-pages/StatusPageCustomDomainsService"
import { RepoSandboxService } from "@maple/backend/services/sandbox/RepoSandboxService"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { PromqlQueryService } from "@maple/backend/services/promql/PromqlQueryService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { SecurityAuditRunReader } from "@maple/backend/services/security-audit/SecurityAuditRunReader"
import { SecurityFindingsService } from "@maple/backend/services/security/SecurityFindingsService"
import { DEFAULT_READ_HORIZON, RetentionService } from "@maple/backend/services/retention/RetentionService"
import type { McpToolRuntimeRequirements } from "../../src/mcp/tools/runtime-services"

export const unimplementedMcpToolServices = Layer.mergeAll(
	Layer.mock(AuditLogService)({}),
	Layer.mock(AgentFeedbackService)({}),
	Layer.mock(AlertsService)({}),
	Layer.mock(AlertDestinationsService)({}),
	Layer.mock(AlertReadModelsService)({}),
	Layer.mock(AlertIncidentAckService)({}),
	Layer.mock(AlertIncidentResolver)({}),
	Layer.mock(AlertIncidentPagesService)({}),
	Layer.mock(AlertRulesService)({}),
	Layer.mock(EscalationChainsService)({}),
	Layer.mock(AlertFlowsService)({}),
	Layer.mock(AlertFlowBacktestService)({}),
	Layer.mock(AlertMaintenanceWindowsService)({}),
	Layer.mock(OnCallSchedulesService)({}),
	Layer.mock(AlertSilencesService)({}),
	Layer.mock(DashboardPersistenceService)({}),
	Layer.mock(DeploymentsService)({}),
	Layer.mock(ErrorActorsService)({}),
	Layer.mock(ErrorIssueReadModelsService)({}),
	ErrorIssueWorkflowService.layer,
	Layer.mock(ErrorIssueMergeService)({}),
	Layer.mock(ErrorGroupingService)({}),
	ErrorPolicyService.layer,
	Layer.mock(ErrorsService)({}),
	Layer.mock(InvestigationService)({}),
	Layer.mock(IssueFixVerificationService)({}),
	Layer.mock(RecommendationIssueService)({}),
	Layer.mock(IntegrationInventoryService)({}),
	Layer.mock(SourcesService)({}),
	Layer.mock(ExternalDataSourceService)({}),
	Layer.mock(RailwayMetricsService)({}),
	Layer.mock(VercelIntegrationService)({}),
	Layer.mock(ScrapeTargetsService)({}),
	Layer.mock(ScrapeTargetRuntimeService)({}),
	Layer.mock(SearchConsoleService)({}),
	Layer.mock(VcsCommitService)({}),
	Layer.mock(VcsSourceService)({}),
	Layer.mock(SetupAuditService)({}),
	Layer.mock(IngestSetupService)({}),
	Layer.mock(OnboardingAgentRunService)({}),
	Layer.mock(SlosService)({}),
	Layer.mock(UptimeMonitorsService)({}),
	Layer.mock(UsersReadService)({}),
	Layer.mock(AiSessionReadService)({}),
	Layer.mock(AiEvaluationReadService)({}),
	Layer.mock(McpReadService)({}),
	Layer.mock(IngestRuleService)({}),
	Layer.mock(ProbeService)({}),
	Layer.mock(StatusPagesService)({}),
	Layer.mock(StatusPageSnapshotBuilder)({}),
	Layer.mock(StatusPageCustomDomainsService)({}),
	Layer.mock(OrganizationFeatureFlagsService)({}),
	Layer.mock(RepoSandboxService)({}),
	// Tools read the horizon to size a lookup: an org that set nothing, with no database behind it.
	Layer.mock(RetentionService)({ readHorizon: () => Effect.succeed(DEFAULT_READ_HORIZON) }),
	Layer.mock(QueryEngineService)({}),
	Layer.mock(PromqlQueryService)({}),
	SecurityAuditRunReader.layer,
	Layer.mock(SecurityFindingsService)({}),
	WarehouseQueryService.layer,
)

/** A tool service the runtime gains without a stand-in here fails to compile, not at test time. */
type Uncovered = Exclude<McpToolRuntimeRequirements, Layer.Success<typeof unimplementedMcpToolServices>>
/** @public Compile-time guard; nothing imports it. */
export const coversEveryToolService: [Uncovered] extends [never] ? true : Uncovered = true
