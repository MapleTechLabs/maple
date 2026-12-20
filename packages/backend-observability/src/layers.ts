import { Layer } from "effect"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { AiEvaluationReadService } from "./services/ai-evaluations/AiEvaluationReadService"
import { SessionCheckScoresService } from "./services/ai-evaluations/SessionCheckScoresService"
import { AiSessionReadService } from "./services/ai-sessions/AiSessionReadService"
import { DashboardPersistenceService } from "./services/dashboards/DashboardPersistenceService"
import { DashboardWidgetDataService } from "./services/dashboards/DashboardWidgetDataService"
import { SharedDashboardService } from "./services/dashboards/SharedDashboardService"
import { DeploymentsService } from "./services/deployments/DeploymentsService"
import { DigestService } from "./services/digest/DigestService"
import { WebAnalyticsDigestService } from "./services/digest/WebAnalyticsDigestService"
import { AgentFeedbackService } from "./services/feedback/AgentFeedbackService"
import { McpReadService } from "./services/mcp/McpReadService"
import { ServiceMapWorldService } from "./services/service-map/ServiceMapWorldService"
import { SessionReplayReadService } from "./services/session-replays/SessionReplayReadService"
import { UsersReadService } from "./services/users/UsersReadService"

/** Dashboards, service map, users, replays, deployments, AI telemetry, digests, and feedback services. */
export const ObservabilityServicesLive = Layer.mergeAll(
	DashboardPersistenceService.layer,
	SharedDashboardService.layer,
	DashboardWidgetDataService.layer,
	ServiceMapWorldService.layer,
	SessionReplayReadService.layer,
	UsersReadService.layer,
	McpReadService.layer,
	DeploymentsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	AiSessionReadService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	AiEvaluationReadService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	SessionCheckScoresService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	DigestService.layer,
	WebAnalyticsDigestService.layer,
	AgentFeedbackService.layer,
)
