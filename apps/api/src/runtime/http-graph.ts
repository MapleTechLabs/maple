import { MapleApi, MapleInternalApi } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { Effect, Layer, String as Str } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { API_CORS_OPTIONS } from "@maple/backend-platform/http/api-cors"
import { rawRoutes } from "@maple/backend-platform/http/raw-routes"
import { Env } from "@maple/backend-platform/Env"
import { ConfigLive } from "./config"
import { HttpAiModelsInternalLive } from "@/routes/internal/ai-models.http"
import { HttpAiEvaluationsInternalLive } from "@/routes/internal/ai-evaluations.http"
import { HttpAiSessionsInternalLive } from "@/routes/internal/ai-sessions.http"
import { HttpMcpInternalLive } from "@/routes/internal/mcp.http"
import { HttpUsersInternalLive } from "@/routes/internal/users.http"
import { HttpAiTriageLive } from "@/routes/internal/ai-triage.http"
import { HttpAnthropicCostLive } from "@/routes/internal/anthropic-cost.http"
import { HttpFeatureRequestsLive } from "@/routes/internal/feature-requests.http"
import { HttpCloudflareCostLive } from "@/routes/internal/cloudflare-cost.http"
import { HttpOpenAiCostLive } from "@/routes/internal/openai-cost.http"
import { HttpMorphCostLive } from "@/routes/internal/morph-cost.http"
import { HttpGithubCostLive } from "@/routes/internal/github-cost.http"
import { HttpOpenRouterCostLive } from "@/routes/internal/openrouter-cost.http"
import { HttpCostBudgetsLive } from "@/routes/internal/cost-budgets.http"
import { HttpCostServiceLinksLive } from "@/routes/internal/cost-service-links.http"
import { HttpOpenRouterKeyLive } from "@/routes/internal/openrouter-key.http"
import { HttpEnterpriseSsoLive } from "@/routes/internal/enterprise-sso.http"
import { HttpPlanetScaleCostLive } from "@/routes/internal/planetscale-cost.http"
import { HttpServiceMapWorldLive } from "@/routes/internal/service-map-world.http"
import { HttpVercelCostLive } from "@/routes/internal/vercel-cost.http"
import { HttpGcpCostLive } from "@/routes/internal/gcp-cost.http"
import { HttpAuthLive, HttpAuthPublicLive, HttpAuthSessionLive } from "@/routes/auth.http"
import { HttpBillingLive } from "@/routes/internal/billing.http"
import { HttpBillingPublicLive } from "@/routes/billing-public.http"
import { HttpEmailPublicLive } from "@/routes/email-public.http"
import { HttpV2SharePublicLive } from "@/routes/v2/share.http"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { HttpDemoLive } from "@/routes/internal/demo.http"
import { AwsOidcRouter } from "@/routes/aws-oidc.http"
import { DiscoveryRouter, instanceApiV2 } from "@/routes/discovery.http"
import { NotFoundRouter } from "@/routes/not-found.http"
import { HttpDigestLive } from "@/routes/internal/digest.http"
import { HttpSetupEmailLive } from "@/routes/internal/setup-email.http"
import { SetupEmailService } from "@maple/backend-core/onboarding/SetupEmailService"
import { HttpSavedViewsLive } from "@/routes/internal/saved-views.http"
import { HttpRolesLive } from "@/routes/internal/roles.http"
import { RolesService } from "@/services/roles/RolesService"
import { HttpCodeReviewLive } from "@/routes/internal/code-review.http"
import { HttpAuditTrailLive } from "@/routes/internal/audit-trail.http"
import { HttpCloudSecurityLive } from "@/routes/internal/cloud-security.http"
import { HttpSecurityAuditReadsLive } from "@maple/backend-security/security-audit/security-audit-reads"
import { HttpDeviceSecurityLive } from "@/routes/internal/device-security.http"
import { HttpComplianceLive } from "@/routes/internal/compliance.http"
import { HttpSecurityFindingsLive } from "@/routes/internal/security-findings.http"
import { HttpDependencyScanLive } from "@/routes/internal/dependency-scan.http"
import { HttpRepoScanLive } from "@/routes/internal/repo-scan.http"
import { HttpErrorsLive } from "@/routes/internal/errors.http"
import { HttpIntegrationsLive } from "@/routes/internal/integrations.http"
import { IntegrationsCallbackRouter } from "@/routes/integrations-callback.http"
import { OAuthDiscoveryRouter } from "@/routes/oauth-discovery.http"
import { OnCallCalendarRouter } from "@/routes/oncall-calendar.http"
import { HttpOrgClickHouseSettingsLive } from "@/routes/internal/org-clickhouse-settings.http"
import {
	HttpOrganizationCreationLive,
	HttpOrganizationRegionLive,
	HttpOrganizationsLive,
} from "@/routes/internal/organizations.http"
import { PlanetScaleWebhookRouter } from "@/routes/webhooks/planetscale.http"
import { AwsEventsRouter } from "@/routes/webhooks/aws-events.http"
import { GcpSecurityEventsRouter } from "@/routes/webhooks/gcp-security.http"
import { HttpQueryEngineLive } from "@/routes/internal/query-engine.http"
import { HttpSessionReplaysInternalLive } from "@/routes/internal/session-replays.http"
import { ShadowInternalRouter } from "@/routes/shadow-internal.http"
import { ScraperInternalRouter } from "@/routes/scraper-internal.http"
import { UptimeHeartbeatRouter, UptimeInternalRouter } from "@/routes/uptime-internal.http"
import { ChatCallbackRouter } from "@/routes/chat-integration.http"
import { VcsWebhookRouter } from "@/routes/webhooks/vcs.http"
import { AutumnWebhookRouter } from "@/routes/webhooks/autumn.http"
import { ClerkWebhookRouter } from "@/routes/webhooks/clerk.http"
import { GoogleAdsConversionsRouter } from "@/routes/google-ads-conversions.http"
import { HttpV2AlertDeliveriesLive } from "@/routes/v2/alert-deliveries.http"
import { HttpV2AlertDestinationsLive } from "@/routes/v2/alert-destinations.http"
import { HttpV2AlertIncidentsLive } from "@/routes/v2/alert-incidents.http"
import { HttpV2EscalationChainsLive } from "@/routes/v2/escalation-chains.http"
import { HttpV2AlertFlowRunsLive, HttpV2AlertFlowsLive } from "@/routes/v2/alert-flows.http"
import { HttpV2OnCallSchedulesLive } from "@/routes/v2/oncall-schedules.http"
import { HttpV2AlertSilencesLive } from "@/routes/v2/alert-silences.http"
import { HttpV2AlertMaintenanceWindowsLive } from "@/routes/v2/alert-maintenance-windows.http"
import { HttpV2AlertRulesLive } from "@/routes/v2/alert-rules.http"
import { HttpV2AnomaliesLive } from "@/routes/v2/anomalies.http"
import { HttpV2ApiKeysLive } from "@/routes/v2/api-keys.http"
import { HttpV2AttributeMappingsLive } from "@/routes/v2/attribute-mappings.http"
import { HttpV2MigrationFilesLive } from "@/routes/v2/migration-files.http"
import { HttpV2SourceMapsLive } from "@/routes/v2/source-maps.http"
import { HttpV2DeploymentsLive } from "@/routes/v2/deployments.http"
import { HttpV2DataSourcesLive } from "@/routes/v2/data-sources.http"
import { HttpV2IngestRulesLive } from "@/routes/v2/ingest-rules.http"
import { HttpV2ProbesLive, HttpV2ProbeReportsLive } from "@/routes/v2/probes.http"
import { HttpV2RetentionLive } from "@/routes/v2/retention.http"
import { HttpV2DashboardsLive } from "@/routes/v2/dashboards.http"
import { V2TransportErrorBoundaryLive } from "@/routes/v2/error-envelope"
import { HttpV2ErrorIssuesLive } from "@/routes/v2/error-issues.http"
import { HttpV2IngestKeysLive } from "@/routes/v2/ingest-keys.http"
import { HttpV2SourcesLive } from "@/routes/v2/sources.http"
import { HttpV2ChatIntegrationsLive } from "@/routes/v2/integrations-chat.http"
import { HttpV2AwsIntegrationsLive } from "@/routes/v2/integrations-aws.http"
import { HttpV2GcpIntegrationsLive } from "@/routes/v2/integrations-gcp.http"
import { HttpV2PlanetScaleIntegrationsLive } from "@/routes/v2/integrations.http"
import { HttpV2InvestigationsLive } from "@/routes/v2/investigations.http"
import { HttpV2AgentFeedbackLive } from "@/routes/v2/agent-feedback.http"
import { HttpV2SmartAlertsLive } from "@/routes/v2/smart-alerts.http"
import { HttpV2McpConnectionsLive } from "@/routes/v2/mcp-connections.http"
import { HttpV2MobileDevicesLive } from "@/routes/v2/mobile-devices.http"
import { HttpV2OrganizationLive } from "@/routes/v2/organization.http"
import { HttpV2InstrumentationRecommendationsLive } from "@/routes/v2/recommendations.http"
import { HttpV2AuditLogLive } from "@/routes/v2/audit-log.http"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { HttpV2ScrapeTargetsLive } from "@/routes/v2/scrape-targets.http"
import { HttpV2UptimeMonitorsLive } from "@/routes/v2/uptime-monitors.http"
import { HttpV2SlosLive } from "@/routes/v2/slos.http"
import { HttpV2StatusPageIncidentsLive, HttpV2StatusPagesLive } from "@/routes/v2/status-pages.http"
import { HttpV2InstrumentationAuditLive } from "@/routes/v2/setup-audit.http"
import { HttpV2OnboardingChecklistLive } from "@/routes/v2/onboarding-checklist.http"
import { HttpV2MigrationsLive } from "@/routes/v2/migrations.http"
import { HttpV2OnboardingAgentRunLive } from "@/routes/v2/onboarding-agent-run.http"
import { HttpV2SupportChannelLive } from "@/routes/v2/support-channel.http"
import { HttpV2TelemetrySignalsLive } from "@/routes/v2/telemetry-signals.http"
import { HttpV2SessionReplaysLive } from "@/routes/v2/session-replays.http"
import { HttpV2UsersLive } from "@/routes/v2/users.http"
import {
	HttpV2EnvironmentsLive,
	HttpV2LogsLive,
	HttpV2MetricsLive,
	HttpV2ServiceMapLive,
	HttpV2ServicesLive,
	HttpV2TracesLive,
} from "@/routes/v2/telemetry.http"
import { HttpV2WidgetPagesLive } from "@/routes/v2/widget-pages.http"
import { HttpV2OnCallOverviewLive, HttpV2WidgetOnCallLive } from "@/routes/v2/oncall-overview.http"
import { HttpV2WidgetSummaryLive } from "@/routes/v2/widget-summary.http"
import { HttpV2PrometheusLive } from "@/routes/v2/prometheus.http"
import { HttpV2WidgetCredentialsLive } from "@/routes/v2/widget-credentials.http"
import { HttpV2DeviceCredentialsLive, HttpV2DeviceTokensLive } from "@/routes/v2/device-credentials.http"
import { DeviceCredentialsService } from "@maple/backend-core/auth/DeviceCredentialsService"
import { ApiAuthorizationLive } from "@maple/backend-core/auth/ApiAuthorizationLive"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import {
	RegionlessSessionAuthorizationLive,
	SessionAuthorizationLive,
} from "@maple/backend-core/auth/SessionAuthorizationLive"
import { UserSessionAuthorizationLive } from "@maple/backend-core/auth/UserSessionAuthorizationLive"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { ApiV2RateLimiter } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { ShareRateLimiter } from "@maple/backend-core/auth/ShareRateLimiter"
import { McpToolRateLimiter } from "@maple/backend-core/auth/McpToolRateLimiter"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import type { ApiPortsLayer } from "@/worker/bindings"

const HealthRouter = HttpRouter.use((router) => router.add("GET", "/health", HttpServerResponse.text("OK")))

// `layerCdn` loads Scalar's browser bundle from jsDelivr at runtime instead of
// inlining its ~MB `standalone.min.js` string into the worker bundle — keeps the
// script out of the deployed bundle (guards the 3 MB worker size limit, error
// 10027). The reference pages depend on jsDelivr being reachable from the browser.
// `/docs` and `/v2/docs` serve the same public v2 reference.
// Pinned: an unpinned tag would run whatever the package publishes next on this origin.
const SCALAR_VERSION = "1.76.4"
const apiReferenceRoute = (path: `/${string}`) =>
	Layer.unwrap(
		Effect.gen(function* () {
			const env = yield* Env
			return HttpApiScalar.layerCdn(instanceApiV2(Str.replace(/\/+$/, "")(env.MAPLE_API_BASE_URL)), {
				path,
				version: SCALAR_VERSION,
			})
		}),
	)
const DocsRoute = apiReferenceRoute("/docs")
const DocsV2Route = apiReferenceRoute("/v2/docs")

const ApiRoutes = HttpApiBuilder.layer(MapleApi).pipe(
	Layer.provide(HttpAuthPublicLive),
	Layer.provide(HttpAuthLive),
	Layer.provide(HttpAuthSessionLive),
	Layer.provide(HttpBillingPublicLive),
	Layer.provide(HttpEmailPublicLive),
	Layer.provide(ApiErrorBoundaryLive),
)

/**
 * The dashboard's private transport, served under `/internal/*`.
 *
 * Session-only: `SessionAuthorizationLive` refuses API-key-shaped bearers, so
 * nothing here is reachable as public API, and it is absent from the API reference.
 */
const ApiInternalRoutes = HttpApiBuilder.layer(MapleInternalApi).pipe(
	Layer.provide(
		Layer.mergeAll(
			HttpQueryEngineLive,
			HttpSessionReplaysInternalLive,
			HttpAiSessionsInternalLive,
			HttpAiEvaluationsInternalLive,
			HttpAiModelsInternalLive,
			HttpMcpInternalLive,
			HttpUsersInternalLive,
		),
	),
	Layer.provide(
		Layer.mergeAll(
			HttpAiTriageLive,
			HttpBillingLive,
			HttpDemoLive,
			HttpAuditTrailLive,
			HttpCloudSecurityLive,
			HttpSecurityAuditReadsLive,
			HttpDeviceSecurityLive,
			HttpComplianceLive,
			HttpSecurityFindingsLive,
			HttpDependencyScanLive,
			HttpRepoScanLive,
			HttpDigestLive,
			HttpSetupEmailLive.pipe(Layer.provide(SetupEmailService.layer)),
			HttpSavedViewsLive,
			// Provided here, like the Clerk webhook's revocation sweep: it needs the audit log, which
			// the auth layers provide below the service graph.
			HttpRolesLive.pipe(Layer.provide(RolesService.layer)),
			HttpCloudflareCostLive,
			HttpAnthropicCostLive,
			HttpFeatureRequestsLive,
			HttpOpenAiCostLive,
			HttpMorphCostLive,
			HttpGithubCostLive,
			HttpPlanetScaleCostLive,
			HttpOpenRouterCostLive,
			HttpCostBudgetsLive,
			HttpCostServiceLinksLive,
			HttpOpenRouterKeyLive,
			HttpEnterpriseSsoLive,
			HttpServiceMapWorldLive,
			HttpVercelCostLive,
			HttpGcpCostLive,
		),
	),
	Layer.provide(
		Layer.mergeAll(
			HttpCodeReviewLive,
			HttpErrorsLive,
			HttpIntegrationsLive,
			HttpOrgClickHouseSettingsLive,
			HttpOrganizationsLive,
			HttpOrganizationCreationLive,
			HttpOrganizationRegionLive,
		),
	),
	Layer.provide(ApiErrorBoundaryLive),
)

const ApiV2Routes = HttpApiBuilder.layer(MapleApiV2).pipe(
	Layer.provide(
		Layer.mergeAll(
			HttpV2ApiKeysLive,
			HttpV2DashboardsLive,
			HttpV2AlertDeliveriesLive,
			HttpV2AlertRulesLive,
			HttpV2AlertDestinationsLive,
			HttpV2AlertIncidentsLive,
			HttpV2EscalationChainsLive,
			HttpV2AlertFlowsLive,
			HttpV2AlertFlowRunsLive,
			HttpV2OnCallSchedulesLive,
			HttpV2AlertSilencesLive,
			HttpV2AlertMaintenanceWindowsLive,
			HttpV2IngestKeysLive,
			HttpV2SourcesLive,
			HttpV2ChatIntegrationsLive,
			HttpV2PlanetScaleIntegrationsLive,
			HttpV2GcpIntegrationsLive,
			HttpV2AwsIntegrationsLive,
			HttpV2ErrorIssuesLive,
			HttpV2AttributeMappingsLive,
			HttpV2MigrationFilesLive,
			HttpV2SourceMapsLive,
			HttpV2DeploymentsLive,
			HttpV2DataSourcesLive,
			HttpV2IngestRulesLive,
			HttpV2ProbesLive,
			HttpV2ProbeReportsLive,
			HttpV2RetentionLive,
			HttpV2AuditLogLive,
			HttpV2ScrapeTargetsLive,
			HttpV2UptimeMonitorsLive,
			HttpV2SlosLive,
			HttpV2StatusPagesLive,
			HttpV2StatusPageIncidentsLive,
			HttpV2InstrumentationRecommendationsLive,
			HttpV2InstrumentationAuditLive,
			HttpV2OnboardingChecklistLive,
			HttpV2OnboardingAgentRunLive,
			HttpV2MigrationsLive,
			HttpV2SupportChannelLive,
			HttpV2TelemetrySignalsLive,
			HttpV2SharePublicLive,
			HttpV2InvestigationsLive,
			HttpV2AnomaliesLive,
			HttpV2OrganizationLive,
			HttpV2MobileDevicesLive,
			HttpV2McpConnectionsLive,
			HttpV2AgentFeedbackLive,
			HttpV2SmartAlertsLive,
			HttpV2SessionReplaysLive,
			HttpV2UsersLive,
			HttpV2TracesLive,
			HttpV2LogsLive,
			HttpV2MetricsLive,
			HttpV2PrometheusLive,
			HttpV2ServicesLive,
			HttpV2ServiceMapLive,
			HttpV2EnvironmentsLive,
			HttpV2WidgetSummaryLive,
			HttpV2WidgetPagesLive,
			HttpV2OnCallOverviewLive,
			HttpV2WidgetOnCallLive,
			HttpV2WidgetCredentialsLive,
			HttpV2DeviceCredentialsLive,
			HttpV2DeviceTokensLive,
		),
	),
	Layer.provide(V2TransportErrorBoundaryLive),
)

const RawRoutes = rawRoutes<Layer.Success<ApiPortsLayer>>()(
	Layer.mergeAll(
		IntegrationsCallbackRouter,
		ChatCallbackRouter,
		OAuthDiscoveryRouter,
		PlanetScaleWebhookRouter,
		AwsEventsRouter,
		GcpSecurityEventsRouter,
		ScraperInternalRouter,
		ShadowInternalRouter,
		UptimeInternalRouter,
		UptimeHeartbeatRouter,
		VcsWebhookRouter,
		ClerkWebhookRouter,
		GoogleAdsConversionsRouter,
		AutumnWebhookRouter,
		HealthRouter,
		DocsRoute,
		DocsV2Route,
		DiscoveryRouter,
		OnCallCalendarRouter,
		AwsOidcRouter,
		// Last by convention only — find-my-way ranks the wildcard below every other
		// route regardless of registration order.
		NotFoundRouter,
	),
)

export const AllRoutes = Layer.mergeAll(ApiRoutes, ApiInternalRoutes, ApiV2Routes, RawRoutes).pipe(
	Layer.provideMerge(HttpRouter.cors(API_CORS_OPTIONS)),
)

export const ApiAuthLive = Layer.mergeAll(
	ApiAuthorizationLive,
	ApiAuthorizationV2Live,
	SessionAuthorizationLive,
	RegionlessSessionAuthorizationLive,
	UserSessionAuthorizationLive,
).pipe(
	Layer.provideMerge(ApiV2RateLimiter.layer),
	Layer.provideMerge(ShareRateLimiter.layer),
	Layer.provideMerge(McpToolRateLimiter.layer),
	Layer.provideMerge(ApiKeysService.layer),
	// `Authorization: DPoP` device tokens; also serves the device credential routes.
	Layer.provideMerge(DeviceCredentialsService.layer),
	Layer.provideMerge(OrganizationRegionService.layer),
	// Denied attempts and audited reads are recorded from inside the auth layers.
	Layer.provideMerge(AuditLogService.layer),
	// Membership verification for `x-maple-org-id`. Only the v2 layer asks for
	// it; without it that layer cannot build, which is deliberate — the header
	// must never end up silently ignored in a runtime that forgot to wire this.
	Layer.provideMerge(OrgMembershipService.layer),
	Layer.provideMerge(Layer.mergeAll(ConfigLive, EdgeCacheServiceLive)),
)
