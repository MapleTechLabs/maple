// Every MCP tool runtime service a test does not exercise: unimplemented mocks that die when
// used, plus the real layers of the four services whose sync members a mock cannot stub.
import { Effect, Layer } from "effect"
import { ProbeService } from "@maple/backend-core/org/ProbeService"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { AgentFeedbackService } from "@maple/backend-observability/feedback/AgentFeedbackService"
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
import { DeploymentsService } from "@maple/backend-observability/deployments/DeploymentsService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorGroupingService } from "@maple/backend-errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { IssueFixVerificationService } from "@maple/backend-errors/IssueFixVerificationService"
import { RecommendationIssueService } from "@maple/backend-errors/RecommendationIssueService"
import { IntegrationInventoryService } from "@maple/backend-integrations/IntegrationInventoryService"
import { SourcesService } from "@maple/backend-core/org/SourcesService"
import { ExternalDataSourceService } from "@maple/backend-integrations/data-sources/ExternalDataSourceService"
import { RailwayMetricsService } from "@maple/backend-integrations/RailwayMetricsService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import { SearchConsoleService } from "@maple/backend-integrations/SearchConsoleService"
import { VcsCommitService } from "@maple/backend-vcs/VcsCommitService"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { SetupAuditService } from "@maple/backend-lifecycle/SetupAuditService"
import { IngestSetupService } from "@maple/backend-core/onboarding/IngestSetupService"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { OnboardingAgentRunService } from "@maple/backend-core/onboarding/OnboardingAgentRunService"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { UsersReadService } from "@maple/backend-observability/users/UsersReadService"
import { AiSessionReadService } from "@maple/backend-observability/ai-sessions/AiSessionReadService"
import { AiEvaluationReadService } from "@maple/backend-observability/ai-evaluations/AiEvaluationReadService"
import { McpReadService } from "@maple/backend-observability/mcp/McpReadService"
import { IngestRuleService } from "@maple/backend-core/org/IngestRuleService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { StatusPagesService } from "@maple/backend-alerting/status-pages/StatusPagesService"
import { StatusPageSnapshotBuilder } from "@maple/backend-alerting/status-pages/StatusPageSnapshotBuilder"
import { StatusPageCustomDomainsService } from "@maple/backend-alerting/status-pages/StatusPageCustomDomainsService"
import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { SecurityAuditRunReader } from "@maple/backend-security/security-audit/SecurityAuditRunReader"
import { SecurityFindingsService } from "@maple/backend-security/security/SecurityFindingsService"
import { DEFAULT_READ_HORIZON, RetentionService } from "@maple/backend-core/retention/RetentionService"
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
	Layer.mock(MigrationService)({ pageUrl: "https://app.example.com/migration" }),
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
