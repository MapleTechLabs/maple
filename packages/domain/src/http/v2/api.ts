import { HttpApi, OpenApi } from "effect/http-api"
import { V2AlertDeliveriesApiGroup } from "./alert-deliveries"
import { V2AlertDestinationsApiGroup } from "./alert-destinations"
import { V2AnomaliesApiGroup } from "./anomalies"
import { V2AlertIncidentsApiGroup } from "./alert-incidents"
import { V2EscalationChainsApiGroup } from "./escalation-chains"
import { V2AlertFlowRunsApiGroup, V2AlertFlowsApiGroup } from "./alert-flows"
import { V2OnCallOverviewApiGroup, V2WidgetOnCallApiGroup } from "./oncall-overview"
import { V2OnCallSchedulesApiGroup } from "./oncall-schedules"
import { V2AlertSilencesApiGroup } from "./alert-silences"
import { V2AlertMaintenanceWindowsApiGroup } from "./alert-maintenance-windows"
import { V2AlertRulesApiGroup } from "./alert-rules"
import { V2ApiKeysApiGroup } from "./api-keys"
import { V2AttributeMappingsApiGroup } from "./attribute-mappings"
import { V2SourceMapsApiGroup } from "./source-maps"
import { V2DeploymentsApiGroup } from "./deployments"
import { V2AuditLogApiGroup } from "./audit-log"
import { V2DashboardsApiGroup } from "./dashboards"
import { V2DataSourcesApiGroup } from "./data-sources"
import { V2DeviceCredentialsApiGroup, V2DeviceTokensApiGroup } from "./device-credentials"
import { V2IngestKeysApiGroup } from "./ingest-keys"
import { V2IngestRulesApiGroup } from "./ingest-rules"
import { V2ProbesApiGroup, V2ProbeReportsApiGroup } from "./probes"
import { V2SourcesApiGroup } from "./sources"
import { V2ChatIntegrationsApiGroup } from "./integrations-chat"
import { V2AwsIntegrationsApiGroup } from "./integrations-aws"
import { V2GcpIntegrationsApiGroup } from "./integrations-gcp"
import { V2PlanetScaleIntegrationsApiGroup } from "./integrations-planetscale"
import { V2ErrorIssuesApiGroup } from "./error-issues"
import { V2InvestigationsApiGroup } from "./investigations"
import { V2AgentFeedbackApiGroup } from "./agent-feedback"
import { V2SmartAlertsApiGroup } from "./smart-alerts"
import { V2MobileDevicesApiGroup } from "./mobile-devices"
import { V2McpConnectionsApiGroup } from "./mcp-connections"
import { V2MigrationFilesApiGroup } from "./migration-files"
import { V2MigrationsApiGroup } from "./migrations"
import { V2OnboardingChecklistApiGroup } from "./onboarding-checklist"
import { V2OnboardingAgentRunApiGroup } from "./onboarding-agent-run"
import { V2OrganizationApiGroup } from "./organization"
import { V2RetentionApiGroup } from "./retention"
import { V2InstrumentationRecommendationsApiGroup } from "./recommendations"
import { V2ScrapeTargetsApiGroup } from "./scrape-targets"
import { V2SessionReplaysApiGroup } from "./session-replays"
import { V2UptimeMonitorsApiGroup } from "./uptime-monitors"
import { V2SlosApiGroup } from "./slos"
import { V2UsersApiGroup } from "./users"
import { V2StatusPageIncidentsApiGroup, V2StatusPagesApiGroup } from "./status-pages"
import { V2InstrumentationAuditApiGroup } from "./setup-audit"
import { V2PrometheusApiGroup } from "./prometheus"
import { V2SupportChannelApiGroup } from "./support-channel"
import { V2TelemetrySignalsApiGroup } from "./telemetry-signals"
import { V2SharePublicApiGroup } from "./share"
import { V2WidgetCredentialsApiGroup } from "./widget-credentials"
import { V2WidgetPagesApiGroup } from "./widget-pages"
import { V2WidgetSummaryApiGroup } from "./widget-summary"
import {
	V2EnvironmentsApiGroup,
	V2LogsApiGroup,
	V2MetricsApiGroup,
	V2ServiceMapApiGroup,
	V2ServicesApiGroup,
	V2TracesApiGroup,
} from "./telemetry"
import { V2SchemaErrors, V2UnexpectedErrors } from "./auth"
import { accessCatalogOf } from "../access-catalog"
import { addAccessRequirements } from "./openapi-access"
import { collapseQueryParameterNullBranches } from "./openapi-nullable"
import { Predicate, Record as Rec, Array as Arr } from "effect"

const HTTP_OPERATION_METHODS = ["get", "post", "put", "patch", "delete", "head"] as const

interface OpenApiResponse {
	headers?: Record<string, unknown>
}
interface OpenApiOperation {
	readonly responses?: Record<string, OpenApiResponse | undefined>
}
type OpenApiPathItem = Partial<Record<(typeof HTTP_OPERATION_METHODS)[number], OpenApiOperation>>
interface OpenApiSpec {
	readonly paths?: Record<string, OpenApiPathItem | undefined>
}

/** Add the rate-limit retry contract to every generated 429 response. */
const addRateLimitResponseHeaders = <S extends OpenApiSpec>(spec: S): S => {
	for (const pathItem of Rec.values(spec.paths ?? {})) {
		if (typeof pathItem !== "object" || pathItem === null) continue
		for (const method of HTTP_OPERATION_METHODS) {
			const operation = pathItem[method]
			if (typeof operation !== "object" || operation === null) continue
			const response = operation.responses?.["429"]
			if (typeof response !== "object" || response === null || response === undefined) continue
			response.headers = {
				...response.headers,
				"Retry-After": {
					description:
						"Seconds to wait or an HTTP-date indicating when the request may be retried.",
					schema: {
						oneOf: [{ type: "integer", minimum: 1 }, { type: "string" }],
					},
					example: 60,
				},
			}
		}
	}
	return spec
}

// The groups, named apart from the class so the document transform can read their access marks.
const v2Groups = HttpApi.make("MapleApiV2")
	.add(V2ApiKeysApiGroup)
	.add(V2DashboardsApiGroup)
	.add(V2AlertRulesApiGroup)
	.add(V2AlertDeliveriesApiGroup)
	.add(V2AlertDestinationsApiGroup)
	.add(V2AlertIncidentsApiGroup)
	.add(V2EscalationChainsApiGroup)
	.add(V2AlertFlowsApiGroup)
	.add(V2AlertFlowRunsApiGroup)
	.add(V2OnCallSchedulesApiGroup)
	.add(V2OnCallOverviewApiGroup)
	.add(V2AlertSilencesApiGroup)
	.add(V2AlertMaintenanceWindowsApiGroup)
	.add(V2IngestKeysApiGroup)
	.add(V2SourcesApiGroup)
	.add(V2ChatIntegrationsApiGroup)
	.add(V2PlanetScaleIntegrationsApiGroup)
	.add(V2GcpIntegrationsApiGroup)
	.add(V2AwsIntegrationsApiGroup)
	.add(V2ErrorIssuesApiGroup)
	.add(V2AttributeMappingsApiGroup)
	.add(V2SourceMapsApiGroup)
	.add(V2DeploymentsApiGroup)
	.add(V2DataSourcesApiGroup)
	.add(V2IngestRulesApiGroup)
	.add(V2ProbesApiGroup)
	.add(V2ProbeReportsApiGroup)
	.add(V2AuditLogApiGroup)
	.add(V2ScrapeTargetsApiGroup)
	.add(V2UptimeMonitorsApiGroup)
	.add(V2SlosApiGroup)
	.add(V2StatusPagesApiGroup)
	.add(V2StatusPageIncidentsApiGroup)
	.add(V2InstrumentationRecommendationsApiGroup)
	.add(V2InstrumentationAuditApiGroup)
	.add(V2TelemetrySignalsApiGroup)
	.add(V2InvestigationsApiGroup)
	.add(V2AnomaliesApiGroup)
	.add(V2OrganizationApiGroup)
	.add(V2RetentionApiGroup)
	.add(V2MigrationsApiGroup)
	.add(V2MigrationFilesApiGroup)
	.add(V2OnboardingChecklistApiGroup)
	.add(V2OnboardingAgentRunApiGroup)
	.add(V2SupportChannelApiGroup)
	.add(V2MobileDevicesApiGroup)
	.add(V2McpConnectionsApiGroup)
	.add(V2AgentFeedbackApiGroup)
	.add(V2SmartAlertsApiGroup)
	.add(V2SessionReplaysApiGroup)
	.add(V2UsersApiGroup)
	.add(V2TracesApiGroup)
	.add(V2LogsApiGroup)
	.add(V2MetricsApiGroup)
	.add(V2PrometheusApiGroup)
	.add(V2ServicesApiGroup)
	.add(V2ServiceMapApiGroup)
	.add(V2EnvironmentsApiGroup)
	.add(V2SharePublicApiGroup)
	.add(V2WidgetSummaryApiGroup)
	.add(V2WidgetPagesApiGroup)
	.add(V2WidgetOnCallApiGroup)
	.add(V2WidgetCredentialsApiGroup)
	.add(V2DeviceCredentialsApiGroup)
	.add(V2DeviceTokensApiGroup)
	.middleware(V2SchemaErrors)
	.middleware(V2UnexpectedErrors)

/**
 * The Maple v2 public API (see docs/api-v2.md).
 *
 * Stripe-style conventions: `/v2/<resource>` nouns, prefixed public IDs,
 * `{object:"list",data,has_more,next_cursor}` list envelopes, the
 * `{error:{type,code,message}}` error envelope, snake_case wire fields,
 * ISO-8601 timestamps, and scoped API keys.
 *
 * Mounted alongside the unversioned `MapleApi` (auth protocols) and the
 * session-only `MapleInternalApi`; groups are added here as they are promoted
 * to the public surface. Dashboard-only operations go to `MapleInternalApi`.
 */
export class MapleApiV2 extends v2Groups.annotateMerge(
	OpenApi.annotations({
		title: "Maple API",
		version: "2.0.0",
		summary: "The public, stability-committed HTTP API for the Maple observability platform.",
		description: Arr.join(
			[
				"The Maple public API is a resource-oriented REST interface for customer-stable resources and workflows.",
				"It follows Stripe's design philosophy, modernized where useful:",
				"",
				"- **Resources** are plural nouns under `/v2` (`/v2/api_keys`). Related resources share a product namespace (`/v2/alerts/rules`, `/v2/alerts/destinations`). Non-CRUD verbs are sub-resource POSTs (`/v2/api_keys/{id}/roll`).",
				"- **Object IDs** are opaque, prefixed strings (`key_…`, `dash_…`) — reversible encodings of internal IDs.",
				"- **Wire format** is snake_case JSON with an `object` type field on every resource and ISO-8601 UTC timestamps.",
				'- **Lists** use cursor pagination and a uniform `{ object: "list", data, has_more, next_cursor }` envelope.',
				"- **Errors** use a uniform `{ error: { _tag, type, code, title, message, retryable, recovery } }` envelope. `_tag` is the semantic Maple error identity; `code` remains the stable public integration key.",
				"- **Auth** is a Bearer API key (`maple_ak_…`) or dashboard session token; keys can be restricted with scopes.",
				"",
				"See `docs/api-v2.md` for the full conventions.",
			],
			"\n",
		),
		servers: [
			{ url: "https://api.maple.dev", description: "Production" },
			{ url: "https://api.eu.maple.dev", description: "Production, EU region" },
		],
		// `info.contact` and top-level `externalDocs` have no dedicated annotation
		// key (they are not in `OpenAPISpecInfo`), so inject them via the api-level
		// spec transform, which receives the whole generated document.
		transform: (spec) => {
			const withRateLimitHeaders = addAccessRequirements(accessCatalogOf([v2Groups]))(
				collapseQueryParameterNullBranches(addRateLimitResponseHeaders(spec)),
			)
			// The generated document is `Record<string, any>`; `info` is checked before it is spread.
			const generatedInfo: unknown = withRateLimitHeaders.info
			const info: Record<PropertyKey, unknown> = Predicate.isObject(generatedInfo) ? generatedInfo : {}
			return {
				...withRateLimitHeaders,
				info: {
					...info,
					contact: {
						name: "Maple Support",
						url: "https://maple.dev",
						email: "support@maple.dev",
					},
				},
				externalDocs: {
					url: "https://api.maple.dev/v2/docs",
					description: "Interactive Maple API reference",
				},
			}
		},
	}),
) {}
