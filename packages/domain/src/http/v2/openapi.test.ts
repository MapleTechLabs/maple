import assert from "node:assert/strict"
import { describe, expect, it } from "@effect/vitest"
import { Option, Schema, Struct, Array as Arr, Record as Rec, String as Str } from "effect"
import { OpenApi } from "effect/http-api"
import { MapleApiV2 } from "./api"
import { V2AlertDestinationMutationResponse } from "./alert-destinations"
import { V2AnomalyIncident, V2AnomalyIncidentTimeseries, V2AnomalySettings } from "./anomalies"
import { V2ApiKey, V2ApiKeyCreateParams, V2ApiKeyMutationResponse, V2ApiKeyWithSecret } from "./api-keys"
import { V2Investigation } from "./investigations"
import { V2Organization } from "./organization"
import { V2SessionReplay, V2SessionReplayListItem } from "./session-replays"
import { V2User, V2UserProfile } from "./users"
import { errorTypeForStatus } from "./errors"

/**
 * Contract freeze: the public v2 OpenAPI surface (paths + methods) is asserted
 * explicitly so an accidental route change fails CI. Additions require
 * updating this list — which is the point.
 *
 * Beyond the route surface, we also freeze the *documentation quality* of the
 * pilot `api_keys` resource: operation summaries/descriptions/ids, tag prose,
 * clean component names, schema-level titles/descriptions/examples, and the
 * security scheme. This makes the first endpoint the reference standard and
 * fails CI if a future edit strips the metadata.
 */
const spec = OpenApi.fromApi(MapleApiV2)

// The generated document carries fields (info.contact, top-level externalDocs,
// security bearerFormat, schema examples) beyond the pruned `OpenAPISpec` type,
// so read the dynamic bits through an untyped view.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, maple/no-record-string-any, typescript/no-explicit-any -- Effect's public OpenAPI type intentionally omits generated extension fields asserted by this contract test.
type GeneratedOpenApiObject = Record<string, any>
const doc = spec as GeneratedOpenApiObject
const schemas = doc.components.schemas as GeneratedOpenApiObject
const paths: GeneratedOpenApiObject = doc.paths
const operation = (method: string, path: string): GeneratedOpenApiObject => paths[path][method]
const afterLastSlash = (ref: string): number =>
	Option.match(Str.lastIndexOf("/")(ref), { onNone: () => 0, onSome: (index) => index + 1 })
const resolveSchema = (schema: GeneratedOpenApiObject): GeneratedOpenApiObject => {
	const ref = schema.$ref as string | undefined
	return ref === undefined ? schema : schemas[Str.slice(afterLastSlash(ref))(ref)]
}
const schemaBranches = (schema: GeneratedOpenApiObject): ReadonlyArray<GeneratedOpenApiObject> => {
	const resolved = resolveSchema(schema)
	const alternatives = (resolved.anyOf ?? resolved.oneOf) as
		| ReadonlyArray<GeneratedOpenApiObject>
		| undefined
	return alternatives === undefined ? [resolved] : Arr.flatMap(alternatives, schemaBranches)
}
const errorTag = (branch: GeneratedOpenApiObject): string => {
	const tag = branch.properties.error.properties._tag
	assert.equal(tag.type, "string")
	assert.equal(tag.enum.length, 1)
	return tag.enum[0] as string
}

const responseErrorTags = (method: string, path: string, status: string): ReadonlyArray<string> => {
	const response = operation(method, path).responses[status] as GeneratedOpenApiObject
	return Arr.map(schemaBranches(response.content["application/json"].schema), errorTag)
}

const OpenApiOperationMetadata = Schema.Struct({
	operationId: Schema.String,
	summary: Schema.String,
	description: Schema.String,
	tags: Schema.Array(Schema.String),
	security: Schema.Array(Schema.Record(Schema.String, Schema.Array(Schema.String))),
	responses: Schema.Record(Schema.String, Schema.Unknown),
})
const decodeOperationMetadata = Schema.decodeUnknownSync(OpenApiOperationMetadata)
const decodeParameterNames = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })))

describe("MapleApiV2 OpenAPI", () => {
	it("exposes exactly the committed v2 paths", () => {
		const surface = Arr.flatMap(Rec.toEntries(spec.paths ?? {}), ([path, item]) =>
			Arr.map(
				Arr.filter(Struct.keys(item ?? {}), (key) =>
					["get", "post", "put", "patch", "delete"].includes(key),
				),
				(method) => `${Str.toUpperCase(method)} ${path}`,
			),
		).sort()

		expect(surface).toEqual([
			"DELETE /v2/alerts/destinations/{id}",
			"DELETE /v2/alerts/escalation_chains/{id}",
			"DELETE /v2/alerts/flows/{id}",
			"DELETE /v2/alerts/maintenance_windows/{id}",
			"DELETE /v2/alerts/oncall_schedules/{id}",
			"DELETE /v2/alerts/oncall_schedules/{id}/calendar_feed",
			"DELETE /v2/alerts/oncall_schedules/{id}/overrides/{override_id}",
			"DELETE /v2/alerts/rules/{id}",
			"DELETE /v2/api_keys/{id}",
			"DELETE /v2/attribute_mappings/{id}",
			"DELETE /v2/dashboards/{id}",
			"DELETE /v2/dashboards/{id}/share",
			"DELETE /v2/dashboards/{id}/widgets/{widget_id}/share",
			"DELETE /v2/data_sources/{id}",
			"DELETE /v2/device_credentials/{installation_id}",
			"DELETE /v2/ingest_rules/{id}",
			"DELETE /v2/integrations/aws/connections/{id}",
			"DELETE /v2/integrations/chat_connectors/{connector}/identity",
			"DELETE /v2/integrations/chat_workspaces/{id}",
			"DELETE /v2/integrations/gcp/connectors/{id}",
			"DELETE /v2/integrations/planetscale",
			"DELETE /v2/mcp_connections/{id}",
			"DELETE /v2/mobile_devices/{token}",
			"DELETE /v2/mobile_devices/{token}/live_activities/{incident_id}",
			"DELETE /v2/scrape_targets/{id}",
			"DELETE /v2/slos/{id}",
			"DELETE /v2/source_maps/{id}",
			"DELETE /v2/sources/{id}",
			"DELETE /v2/status_page_incidents/{id}",
			"DELETE /v2/status_pages/{id}",
			"DELETE /v2/status_pages/{id}/break_glass",
			"DELETE /v2/status_pages/{id}/components/{component_id}",
			"DELETE /v2/status_pages/{id}/custom_domain",
			"DELETE /v2/status_pages/{id}/password",
			"DELETE /v2/uptime_monitors/{id}",
			"DELETE /v2/widget_credentials/{installation_id}",
			"GET /v2/agent_feedback",
			"GET /v2/alerts/deliveries",
			"GET /v2/alerts/destinations",
			"GET /v2/alerts/destinations/{id}",
			"GET /v2/alerts/escalation_chains",
			"GET /v2/alerts/escalation_chains/{id}",
			"GET /v2/alerts/flow_runs/{id}",
			"GET /v2/alerts/flows",
			"GET /v2/alerts/flows/{id}",
			"GET /v2/alerts/flows/{id}/runs",
			"GET /v2/alerts/incidents",
			"GET /v2/alerts/incidents/{id}",
			"GET /v2/alerts/incidents/{id}/events",
			"GET /v2/alerts/maintenance_windows",
			"GET /v2/alerts/maintenance_windows/{id}",
			"GET /v2/alerts/oncall_overview",
			"GET /v2/alerts/oncall_schedules",
			"GET /v2/alerts/oncall_schedules/{id}",
			"GET /v2/alerts/oncall_schedules/{id}/oncall",
			"GET /v2/alerts/oncall_schedules/{id}/overrides",
			"GET /v2/alerts/oncall_schedules/{id}/shifts",
			"GET /v2/alerts/rules",
			"GET /v2/alerts/rules/{id}",
			"GET /v2/alerts/rules/{id}/checks",
			"GET /v2/alerts/rules/{id}/checks/summary",
			"GET /v2/alerts/silences",
			"GET /v2/alerts/silences/{id}",
			"GET /v2/anomalies/incidents",
			"GET /v2/anomalies/incidents/service_counts",
			"GET /v2/anomalies/incidents/{id}",
			"GET /v2/anomalies/incidents/{id}/timeseries",
			"GET /v2/anomalies/settings",
			"GET /v2/api_keys",
			"GET /v2/api_keys/{id}",
			"GET /v2/attribute_mappings",
			"GET /v2/attribute_mappings/{id}",
			"GET /v2/audit_log",
			"GET /v2/dashboards",
			"GET /v2/dashboards/templates",
			"GET /v2/dashboards/{id}",
			"GET /v2/dashboards/{id}/share",
			"GET /v2/dashboards/{id}/shares",
			"GET /v2/dashboards/{id}/versions",
			"GET /v2/dashboards/{id}/versions/{version_id}",
			"GET /v2/dashboards/{id}/widgets/{widget_id}/share",
			"GET /v2/data_sources",
			"GET /v2/data_sources/{id}",
			"GET /v2/data_sources/{id}/catalog",
			"GET /v2/deployments",
			"GET /v2/deployments/{id}",
			"GET /v2/device_credentials/{installation_id}/attestation_challenge",
			"GET /v2/environments",
			"GET /v2/error_issues",
			"GET /v2/error_issues/service_counts",
			"GET /v2/error_issues/{id}",
			"GET /v2/ingest_keys",
			"GET /v2/ingest_keys/public",
			"GET /v2/ingest_rules",
			"GET /v2/ingest_rules/stats",
			"GET /v2/ingest_rules/suggestions",
			"GET /v2/ingest_rules/{id}",
			"GET /v2/instrumentation/audit",
			"GET /v2/instrumentation/recommendations",
			"GET /v2/instrumentation/signals",
			"GET /v2/integrations/aws",
			"GET /v2/integrations/aws/connections/{id}/ingest",
			"GET /v2/integrations/aws/connections/{id}/setup",
			"GET /v2/integrations/chat_connectors",
			"GET /v2/integrations/chat_workspaces/{id}/destinations",
			"GET /v2/integrations/gcp",
			"GET /v2/integrations/planetscale",
			"GET /v2/integrations/planetscale/databases",
			"GET /v2/integrations/planetscale/organizations",
			"GET /v2/integrations/planetscale/webhook_config",
			"GET /v2/investigations",
			"GET /v2/investigations/{id}",
			"GET /v2/logs/{id}",
			"GET /v2/mcp_connections",
			"GET /v2/metrics",
			"GET /v2/metrics/prometheus/api/v1/alerts",
			"GET /v2/metrics/prometheus/api/v1/format_query",
			"GET /v2/metrics/prometheus/api/v1/label/{name}/values",
			"GET /v2/metrics/prometheus/api/v1/labels",
			"GET /v2/metrics/prometheus/api/v1/metadata",
			"GET /v2/metrics/prometheus/api/v1/query",
			"GET /v2/metrics/prometheus/api/v1/query_exemplars",
			"GET /v2/metrics/prometheus/api/v1/query_range",
			"GET /v2/metrics/prometheus/api/v1/rules",
			"GET /v2/metrics/prometheus/api/v1/series",
			"GET /v2/metrics/prometheus/api/v1/status/buildinfo",
			"GET /v2/metrics/prometheus/api/v1/status/config",
			"GET /v2/metrics/prometheus/api/v1/status/flags",
			"GET /v2/migrations",
			"GET /v2/migrations/current",
			"GET /v2/migrations/{id}",
			"GET /v2/migrations/{id}/days",
			"GET /v2/migrations/{id}/items",
			"GET /v2/mobile_devices",
			"GET /v2/onboarding/agent_run",
			"GET /v2/onboarding/agent_run/latest",
			"GET /v2/onboarding/checklist",
			"GET /v2/organization",
			"GET /v2/probes/config",
			"GET /v2/retention",
			"GET /v2/scrape_targets",
			"GET /v2/scrape_targets/{id}",
			"GET /v2/scrape_targets/{id}/checks",
			"GET /v2/service_map",
			"GET /v2/services",
			"GET /v2/services/{name}",
			"GET /v2/services/{name}/overview",
			"GET /v2/session_replays/{id}",
			"GET /v2/session_replays/{id}/events",
			"GET /v2/session_replays/{id}/manifest",
			"GET /v2/session_replays/{id}/transcript",
			"GET /v2/slos",
			"GET /v2/slos/statuses",
			"GET /v2/slos/{id}",
			"GET /v2/slos/{id}/history",
			"GET /v2/slos/{id}/status",
			"GET /v2/smart_alerts/settings",
			"GET /v2/smart_alerts/shadow",
			"GET /v2/smart_alerts/shadow/decisions",
			"GET /v2/source_maps",
			"GET /v2/sources",
			"GET /v2/sources/usage",
			"GET /v2/sources/{id}",
			"GET /v2/sources/{id}/usage",
			"GET /v2/status_page_incidents",
			"GET /v2/status_page_incidents/{id}",
			"GET /v2/status_pages",
			"GET /v2/status_pages/{id}",
			"GET /v2/status_pages/{id}/components",
			"GET /v2/status_pages/{id}/config",
			"GET /v2/status_pages/{id}/custom_domain",
			"GET /v2/status_pages/{id}/view",
			"GET /v2/support/slack_channel",
			"GET /v2/traces/{trace_id}",
			"GET /v2/traces/{trace_id}/spans/{span_id}",
			"GET /v2/uptime_monitors",
			"GET /v2/uptime_monitors/{id}",
			"GET /v2/users",
			"GET /v2/users/{user_id}",
			"GET /v2/users/{user_id}/activity",
			"GET /v2/users/{user_id}/issues",
			"GET /v2/widget_summary",
			"GET /v2/widget_summary/oncall",
			"GET /v2/widget_summary/pages",
			"PATCH /v2/alerts/destinations/{id}",
			"PATCH /v2/alerts/escalation_chains/{id}",
			"PATCH /v2/alerts/flows/{id}",
			"PATCH /v2/alerts/maintenance_windows/{id}",
			"PATCH /v2/alerts/oncall_schedules/{id}",
			"PATCH /v2/alerts/rules/{id}",
			"PATCH /v2/alerts/silences/{id}",
			"PATCH /v2/anomalies/settings",
			"PATCH /v2/attribute_mappings/{id}",
			"PATCH /v2/dashboards/{id}",
			"PATCH /v2/data_sources/{id}",
			"PATCH /v2/data_sources/{id}/catalog/entries/{entry}",
			"PATCH /v2/ingest_rules/{id}",
			"PATCH /v2/integrations/aws/connections/{id}",
			"PATCH /v2/integrations/chat_workspaces/{id}",
			"PATCH /v2/integrations/gcp/connectors/{id}",
			"PATCH /v2/integrations/planetscale",
			"PATCH /v2/migrations/{id}",
			"PATCH /v2/retention",
			"PATCH /v2/retention/sources/{id}",
			"PATCH /v2/scrape_targets/{id}",
			"PATCH /v2/slos/{id}",
			"PATCH /v2/sources/{id}",
			"PATCH /v2/status_page_incidents/{id}",
			"PATCH /v2/status_pages/{id}",
			"PATCH /v2/status_pages/{id}/components/{component_id}",
			"PATCH /v2/uptime_monitors/{id}",
			"POST /v2/agent_feedback",
			"POST /v2/alerts/destinations",
			"POST /v2/alerts/destinations/telegram/chats",
			"POST /v2/alerts/destinations/{id}/test",
			"POST /v2/alerts/escalation_chains",
			"POST /v2/alerts/flow_runs/{id}/cancel",
			"POST /v2/alerts/flows",
			"POST /v2/alerts/flows/backtest",
			"POST /v2/alerts/flows/validate",
			"POST /v2/alerts/incidents/{id}/acknowledge",
			"POST /v2/alerts/incidents/{id}/resolve",
			"POST /v2/alerts/incidents/{id}/unacknowledge",
			"POST /v2/alerts/maintenance_windows",
			"POST /v2/alerts/oncall_schedules",
			"POST /v2/alerts/oncall_schedules/{id}/calendar_feed",
			"POST /v2/alerts/oncall_schedules/{id}/overrides",
			"POST /v2/alerts/rules",
			"POST /v2/alerts/rules/preview",
			"POST /v2/alerts/rules/test",
			"POST /v2/alerts/silences",
			"POST /v2/alerts/silences/{id}/end",
			"POST /v2/anomalies/incidents/{id}/resolve",
			"POST /v2/api_keys",
			"POST /v2/api_keys/{id}/roll",
			"POST /v2/attribute_mappings",
			"POST /v2/dashboards",
			"POST /v2/dashboards/import/grafana",
			"POST /v2/dashboards/import/perses",
			"POST /v2/dashboards/templates/{template_id}/instantiate",
			"POST /v2/dashboards/templates/{template_id}/preview",
			"POST /v2/dashboards/{id}/share/rotate",
			"POST /v2/dashboards/{id}/versions/{version_id}/restore",
			"POST /v2/dashboards/{id}/widget_data",
			"POST /v2/dashboards/{id}/widgets/{widget_id}/share/rotate",
			"POST /v2/data_sources",
			"POST /v2/data_sources/{id}/catalog/refresh",
			"POST /v2/data_sources/{id}/test",
			"POST /v2/deployments",
			"POST /v2/device_tokens",
			"POST /v2/error_issues/{id}/claim",
			"POST /v2/error_issues/{id}/merge",
			"POST /v2/error_issues/{id}/release",
			"POST /v2/error_issues/{id}/transitions",
			"POST /v2/error_issues/{id}/unmerge",
			"POST /v2/ingest_keys/private/roll",
			"POST /v2/ingest_keys/public/roll",
			"POST /v2/ingest_rules",
			"POST /v2/ingest_rules/preview",
			"POST /v2/ingest_rules/reorder",
			"POST /v2/instrumentation/recommendations/{id}/dismiss",
			"POST /v2/instrumentation/recommendations/{id}/reopen",
			"POST /v2/integrations/aws/connections",
			"POST /v2/integrations/aws/connections/{id}/check",
			"POST /v2/integrations/aws/connections/{id}/events_key/rotate",
			"POST /v2/integrations/chat_connectors/{connector}/identity/link",
			"POST /v2/integrations/chat_connectors/{connector}/install",
			"POST /v2/integrations/gcp/connectors",
			"POST /v2/integrations/gcp/connectors/{id}/confirm_removal",
			"POST /v2/integrations/gcp/connectors/{id}/setup_scripts",
			"POST /v2/integrations/planetscale/connect",
			"POST /v2/integrations/planetscale/events",
			"POST /v2/integrations/planetscale/metrics_token",
			"POST /v2/integrations/planetscale/query_insights",
			"POST /v2/integrations/planetscale/select_organization",
			"POST /v2/investigations",
			"POST /v2/investigations/{id}/restart",
			"POST /v2/investigations/{id}/status",
			"POST /v2/logs/breakdown",
			"POST /v2/logs/search",
			"POST /v2/logs/timeseries",
			"POST /v2/metrics/breakdown",
			"POST /v2/metrics/prometheus/api/v1/format_query",
			"POST /v2/metrics/prometheus/api/v1/labels",
			"POST /v2/metrics/prometheus/api/v1/query",
			"POST /v2/metrics/prometheus/api/v1/query_exemplars",
			"POST /v2/metrics/prometheus/api/v1/query_range",
			"POST /v2/metrics/prometheus/api/v1/series",
			"POST /v2/metrics/timeseries",
			"POST /v2/migrations",
			"POST /v2/migrations/{id}/alerts/enable",
			"POST /v2/migrations/{id}/days",
			"POST /v2/migrations/{id}/files",
			"POST /v2/mobile_devices/test_page",
			"POST /v2/onboarding/agent_run",
			"POST /v2/onboarding/agent_run/status",
			"POST /v2/onboarding/checklist/claim",
			"POST /v2/probe_reports",
			"POST /v2/scrape_targets",
			"POST /v2/scrape_targets/{id}/probe",
			"POST /v2/services/health",
			"POST /v2/session_replays/for_trace",
			"POST /v2/session_replays/search",
			"POST /v2/share/alert-chart",
			"POST /v2/share/chat-chart",
			"POST /v2/share/og-card",
			"POST /v2/share/og-meta",
			"POST /v2/share/resolve",
			"POST /v2/share/widget-data",
			"POST /v2/slos",
			"POST /v2/source_maps",
			"POST /v2/sources",
			"POST /v2/sources/{id}/pause",
			"POST /v2/sources/{id}/resume",
			"POST /v2/sources/{id}/roll",
			"POST /v2/status_page_incidents",
			"POST /v2/status_page_incidents/{id}/updates",
			"POST /v2/status_pages",
			"POST /v2/status_pages/preview",
			"POST /v2/status_pages/{id}/components",
			"POST /v2/status_pages/{id}/components/reorder",
			"POST /v2/status_pages/{id}/custom_domain/check",
			"POST /v2/status_pages/{id}/publish",
			"POST /v2/status_pages/{id}/rotate_break_glass",
			"POST /v2/support/slack_channel/invite",
			"POST /v2/traces/breakdown",
			"POST /v2/traces/search",
			"POST /v2/traces/timeseries",
			"POST /v2/uptime_monitors",
			"POST /v2/uptime_monitors/test",
			"POST /v2/widget_summary/pages/{id}/acknowledge",
			"PUT /v2/anomalies/incidents/{id}/issue",
			"PUT /v2/dashboards/{id}/share",
			"PUT /v2/dashboards/{id}/widgets/{widget_id}/share",
			"PUT /v2/device_credentials/{installation_id}",
			"PUT /v2/error_issues/{id}/severity",
			"PUT /v2/mobile_devices/{token}",
			"PUT /v2/mobile_devices/{token}/live_activities/{incident_id}",
			"PUT /v2/smart_alerts/settings",
			"PUT /v2/status_pages/{id}/config",
			"PUT /v2/status_pages/{id}/custom_domain",
			"PUT /v2/status_pages/{id}/password",
			"PUT /v2/widget_credentials/{installation_id}",
		])
	})

	/**
	 * Operations served without a bearer credential.
	 *
	 * An allowlist by operationId, not a path prefix or a group check: the point
	 * is that a further unauthenticated operation cannot appear in this API
	 * without someone editing this constant. Share links are the only case — the
	 * token in the request body *is* the credential, and requiring a bearer
	 * alongside it would mean the link only worked for people who did not need it.
	 *
	 * The two OG operations are the same surface seen from the crawler side: one
	 * is the page worker asking what tags to inline for a link, the other is the
	 * preview image asking what to draw for a signed image id. Neither can be
	 * bearer-authenticated, because the caller is a link preview.
	 *
	 * These still carry every other operation guarantee below, and every common
	 * error envelope except `401`, which they cannot emit.
	 */
	const PUBLIC_OPERATION_IDS: ReadonlySet<string> = new Set([
		"resolveShare",
		"resolveShareWidgetData",
		"resolveShareOgMeta",
		"resolveShareOgCard",
		"resolveAlertChart",
		"resolveChatChart",
		// The DPoP token endpoint: the signed proof in the `DPoP` header is the credential.
		"issueDeviceToken",
	])

	/**
	 * The public operations that still *consult* a session when one is present,
	 * which is what makes "wrong organization" an answer they can give.
	 */
	const SESSION_READING_PUBLIC_OPERATION_IDS: ReadonlySet<string> = new Set([
		"resolveShare",
		"resolveShareWidgetData",
	])

	it("gives every operation complete metadata, security, and common error envelopes", () => {
		const operations = Arr.flatMap(Rec.toEntries(spec.paths ?? {}), ([path, item]) =>
			Arr.map(
				// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
				Arr.filter(Object.entries(item ?? {}), ([method]) =>
					["get", "post", "put", "patch", "delete"].includes(method),
				),
				([method, op]) => ({ method, path, op: decodeOperationMetadata(op) }),
			),
		)
		const operationIds = new Set<string>()
		for (const { method, path, op } of operations) {
			expect(op.operationId, `${Str.toUpperCase(method)} ${path} operationId`).toEqual(
				expect.any(String),
			)
			expect(operationIds.has(op.operationId), `${op.operationId} is unique`).toBe(false)
			operationIds.add(op.operationId)
			expect(op.summary).toEqual(expect.any(String))
			expect(op.summary.length).toBeGreaterThan(0)
			expect(op.description.length).toBeGreaterThan(20)
			expect(op.tags).toHaveLength(1)
			const isPublic = PUBLIC_OPERATION_IDS.has(op.operationId)
			expect(op.security, `${op.operationId} security`).toEqual(isPublic ? [] : [{ bearer: [] }])
			// 401 and 403 describe a credential being rejected, so an operation only
			// declares them if presenting one can change its answer. Every authed
			// operation can; among the public ones, only the two that read an
			// optional session to decide whether an org-only link opens. The OG
			// operations answer a link preview, which has no credential to present
			// and no way to acquire one, so for them those statuses would be
			// unreachable documentation.
			const readsSession = SESSION_READING_PUBLIC_OPERATION_IDS.has(op.operationId)
			const commonStatuses = !isPublic
				? ["400", "401", "403", "429", "500", "504"]
				: readsSession
					? ["400", "403", "429", "500", "504"]
					: ["400", "429", "500", "504"]
			for (const status of commonStatuses) {
				expect(
					op.responses[status],
					`${Str.toUpperCase(method)} ${path} declares ${status}`,
				).toBeDefined()
			}
			const rateLimitResponse = op.responses["429"] as GeneratedOpenApiObject
			expect(rateLimitResponse.headers?.["Retry-After"]).toMatchObject({
				description: expect.any(String),
				schema: {
					oneOf: [{ type: "integer", minimum: 1 }, { type: "string" }],
				},
				example: 60,
			})
		}
	})

	it("uses clean, unprefixed component schema names", () => {
		const names = Rec.keys(schemas)
		expect(names).toEqual(
			expect.arrayContaining([
				"ApiKey",
				"ApiKeyWithSecret",
				"ApiKeyMutationResponse",
				"ApiKeyCreateParams",
				"ApiKeyList",
				"Scope",
			]),
		)
		expect(names).toEqual(
			expect.arrayContaining([
				"InvalidRequestError",
				"InvalidCredentialsError",
				"InsufficientScopeError",
				"ApiKeyNotFoundError",
				"RateLimitError",
				"ApiKeyPersistenceError",
			]),
		)
		// No internal / v2-prefixed / namespaced identifiers leaked into the public spec.
		expect(
			Arr.some(
				names,
				(n) => Str.startsWith("V2")(n) || Str.includes("@maple")(n) || Str.includes("/")(n),
			),
		).toBe(false)
	})

	it("freezes the signal-scoped telemetry operations, examples, and result schemas", () => {
		expect(spec.paths?.["/v2/query"]).toBeUndefined()
		for (const [path, operationId, resultSchema] of [
			["/v2/traces/timeseries", "queryTraceTimeseries", "TraceTimeseriesResult"],
			["/v2/traces/breakdown", "queryTraceBreakdown", "TraceBreakdownResult"],
			["/v2/logs/timeseries", "queryLogTimeseries", "LogTimeseriesResult"],
			["/v2/logs/breakdown", "queryLogBreakdown", "LogBreakdownResult"],
			["/v2/metrics/timeseries", "queryMetricsTimeseries", "MetricTimeseriesResult"],
			["/v2/metrics/breakdown", "queryMetricBreakdown", "MetricBreakdownResult"],
		] as const) {
			const op = operation("post", path)
			expect(op.operationId).toBe(operationId)
			expect(op.responses["200"].content["application/json"].schema.$ref).toBe(
				`#/components/schemas/${resultSchema}`,
			)
			expect(schemas[resultSchema].examples).toHaveLength(1)
		}
	})

	it("documents the ApiKey schema with a title, description, and a decodable example", () => {
		const apiKey = schemas["ApiKey"]
		expect(apiKey.title).toBe("API Key")
		expect(apiKey.description.length).toBeGreaterThan(20)
		expect(apiKey.examples).toHaveLength(1)
		// The example is authored in wire shape — it must decode through the schema.
		const decoded = Schema.decodeUnknownSync(V2ApiKey)(apiKey.examples[0])
		expect(apiKey.examples[0].id).toMatch(/^key_/)
		expect(decoded.object).toBe("api_key")

		expect(apiKey.properties.name.description).toEqual(expect.any(String))
		expect(apiKey.properties.name.examples).toEqual(["ci-pipeline"])
		expect(apiKey.properties.key_prefix.description).toContain("secret")
	})

	it("documents ApiKeyWithSecret and ApiKeyCreateParams with decodable examples", () => {
		const withSecret = schemas["ApiKeyWithSecret"]
		expect(withSecret.title).toBe("API Key (with secret)")
		expect(withSecret.properties.secret.description).toContain("once")
		expect(() => Schema.decodeUnknownSync(V2ApiKeyWithSecret)(withSecret.examples[0])).not.toThrow()
		expect(withSecret.properties.txid.$ref).toBe("#/components/schemas/_maple_PostgresTransactionId")
		expect(schemas["_maple_PostgresTransactionId"].allOf).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					description: expect.stringContaining("reconciliation"),
					// Exported only because the regex carries `u`; a plain one is dropped from the spec.
					pattern: "^\\d+$",
				}),
			]),
		)

		const mutation = schemas["ApiKeyMutationResponse"]
		expect(() => Schema.decodeUnknownSync(V2ApiKeyMutationResponse)(mutation.examples[0])).not.toThrow()

		const createParams = schemas["ApiKeyCreateParams"]
		expect(createParams.examples).toHaveLength(1)
		expect(() => Schema.decodeUnknownSync(V2ApiKeyCreateParams)(createParams.examples[0])).not.toThrow()
	})

	it("documents the Phase-1 resource schemas with decodable wire examples", () => {
		const cases = [
			["Investigation", Schema.decodeUnknownSync(V2Investigation), "investigation"],
			["AnomalyIncident", Schema.decodeUnknownSync(V2AnomalyIncident), "anomaly_incident"],
			[
				"AnomalyIncidentTimeseries",
				Schema.decodeUnknownSync(V2AnomalyIncidentTimeseries),
				"anomaly_incident.timeseries",
			],
			["AnomalySettings", Schema.decodeUnknownSync(V2AnomalySettings), "anomaly_settings"],
			["Organization", Schema.decodeUnknownSync(V2Organization), "organization"],
			["SessionReplayListItem", Schema.decodeUnknownSync(V2SessionReplayListItem), "session_replay"],
			["SessionReplay", Schema.decodeUnknownSync(V2SessionReplay), "session_replay"],
			["User", Schema.decodeUnknownSync(V2User), "user"],
			["UserProfile", Schema.decodeUnknownSync(V2UserProfile), "user"],
		] as const
		for (const [name, decode, objectType] of cases) {
			const component = schemas[name]
			expect(component, `component ${name} present`).toBeDefined()
			expect(component.examples, `${name} has an example`).toHaveLength(1)
			const decoded = decode(component.examples[0])
			expect(decoded.object).toBe(objectType)
		}
	})

	it("documents alert-destination mutation sync metadata", () => {
		const mutation = schemas["AlertDestinationMutationResponse"]
		expect(() =>
			Schema.decodeUnknownSync(V2AlertDestinationMutationResponse)(mutation.examples[0]),
		).not.toThrow()
		expect(mutation.properties.txid.$ref).toBe("#/components/schemas/_maple_PostgresTransactionId")
		expect(operation("post", "/v2/alerts/destinations").responses["200"]).toBeDefined()
	})

	it("publishes a chat workspace's switches as always sent, and optional on update", () => {
		const switches = ["alerts_enabled", "direct_messages_enabled", "assistant_enabled"]
		expect(schemas["ChatWorkspace"].required).toEqual(expect.arrayContaining(switches))
		const update: ReadonlyArray<string> = schemas["ChatWorkspaceUpdateParams"].required ?? []
		expect(Arr.intersection(update, switches)).toEqual([])
	})

	it("gives every error response an exhaustive literal-tag union", () => {
		// Many operations reference the same component. Verify each union and status
		// on every operation, and each component's field declarations once.
		const checked = new WeakSet<GeneratedOpenApiObject>()
		for (const [path, item] of Rec.toEntries(spec.paths ?? {})) {
			// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
			for (const [method, candidate] of Object.entries(item ?? {})) {
				if (!["get", "post", "put", "patch", "delete"].includes(method)) continue
				const op = candidate as GeneratedOpenApiObject
				for (const status of Rec.keys(op.responses)) {
					if (Number(status) < 400) continue
					const label = `${Str.toUpperCase(method)} ${path} ${status}`
					const branches = schemaBranches(op.responses[status].content["application/json"].schema)
					const tags = Arr.map(branches, errorTag)
					assert.ok(tags.length > 0, `${label} has tags`)
					assert.equal(new Set(tags).size, tags.length, `${label} tags are unique`)
					const category = errorTypeForStatus(
						Number(status) as Parameters<typeof errorTypeForStatus>[0],
					)
					for (const envelope of branches) {
						const body = envelope.properties.error as GeneratedOpenApiObject
						assert.deepEqual(body.properties.type.enum, [category], `${label} status category`)
						if (checked.has(envelope)) continue
						checked.add(envelope)
						assert.match(errorTag(envelope), /^@maple\/http\//, `${label} tag`)
						assert.deepEqual(envelope.required, ["error"], `${label} envelope fields`)
						assert.equal(envelope.additionalProperties, false, `${label} envelope is closed`)
						assert.deepEqual(
							body.required,
							["_tag", "type", "code", "title", "message", "retryable", "recovery"],
							`${label} body fields`,
						)
						assert.equal(body.additionalProperties, false, `${label} body is closed`)
						for (const field of ["code", "title", "retryable", "recovery"]) {
							assert.equal(body.properties[field].enum.length, 1, `${label} ${field} is exact`)
						}
						assert.equal(body.properties.message.type, "string", `${label} message`)
					}
				}
			}
		}
	})

	it("publishes operation-specific tags for previously collapsed failures", () => {
		expect(responseErrorTags("get", "/v2/api_keys/{id}", "404")).toEqual([
			"@maple/http/errors/ApiKeyNotFoundError",
		])
		expect(responseErrorTags("get", "/v2/integrations/planetscale/organizations", "401")).toEqual([
			"@maple/http/errors/IntegrationsRevokedError",
			"@maple/http/v2/InvalidCredentialsError",
			"@maple/http/v2/InvalidDpopProofError",
			"@maple/http/errors/UnauthorizedError",
		])
		expect(responseErrorTags("get", "/v2/session_replays/{id}/events", "413")).toEqual([
			"@maple/http/v2/SessionReplayRangeTooLargeError",
		])
		expect(responseErrorTags("post", "/v2/alerts/rules/test", "429")).toEqual([
			"@maple/http/errors/WarehouseQuotaExceededError",
			"@maple/http/v2/RateLimitError",
		])
		expect(responseErrorTags("post", "/v2/traces/timeseries", "500")).toEqual([
			"@maple/http/errors/WarehouseMalformedQueryError",
			"@maple/http/errors/WarehouseScopeError",
			"@maple/http/errors/OrgClickHouseSettingsEncryptionError",
			"@maple/http/errors/QueryEngineResultMismatchError",
			"@maple/http/v2/ResponseSchemaError",
			"@maple/http/v2/UnexpectedError",
		])
	})

	it("does not advertise service errors that v2 handlers cannot emit", () => {
		const serializedSpec = JSON.stringify(spec)
		expect(serializedSpec).not.toContain("@maple/http/errors/QueryEngineExecutionError")
		expect(serializedSpec).not.toContain("@maple/http/errors/WarehouseValidationError")
		expect(responseErrorTags("post", "/v2/api_keys", "403")).toEqual([
			"@maple/http/v2/InsufficientPermissionsError",
			"@maple/http/v2/InsufficientScopeError",
			// From `AuthorizationV2` itself, so every v2 operation carries it: a request
			// can always name an organization (`x-maple-org-id`) the caller is not in.
			"@maple/http/v2/OrganizationAccessDeniedError",
			// Also `AuthorizationV2`: a session token with no active organization.
			"@maple/http/v2/NoActiveOrganizationError",
			// Also `AuthorizationV2`: a session for an organization another region serves.
			"@maple/http/errors/OrganizationWrongRegionError",
		])
		expect(responseErrorTags("get", "/v2/ingest_keys", "403")).toEqual([
			"@maple/http/v2/InsufficientPermissionsError",
			"@maple/http/v2/InsufficientScopeError",
			// From `AuthorizationV2` itself, so every v2 operation carries it: a request
			// can always name an organization (`x-maple-org-id`) the caller is not in.
			"@maple/http/v2/OrganizationAccessDeniedError",
			// Also `AuthorizationV2`: a session token with no active organization.
			"@maple/http/v2/NoActiveOrganizationError",
			// Also `AuthorizationV2`: a session for an organization another region serves.
			"@maple/http/errors/OrganizationWrongRegionError",
		])
	})

	it("preserves exact PlanetScale token failures on scrape probes", () => {
		const path = "/v2/scrape_targets/{id}/probe"
		expect(responseErrorTags("post", path, "409")).toContain(
			"@maple/http/errors/IntegrationsNotConnectedError",
		)
		expect(responseErrorTags("post", path, "401")).toContain(
			"@maple/http/errors/IntegrationsRevokedError",
		)
		expect(responseErrorTags("post", path, "502")).toContain(
			"@maple/http/errors/IntegrationsUpstreamError",
		)
		const declaredTags = Arr.flatMap(["400", "401", "409", "500", "502", "503"], (status) =>
			responseErrorTags("post", path, status),
		)
		expect(declaredTags).not.toContain("@maple/http/errors/ScrapeTargetAuthError")
	})

	it("preserves managed scrape-target failures on PlanetScale mutations", () => {
		for (const path of [
			"/v2/integrations/planetscale/select_organization",
			"/v2/integrations/planetscale/metrics_token",
		]) {
			expect(responseErrorTags("post", path, "400")).toContain(
				"@maple/http/errors/ScrapeTargetValidationError",
			)
			expect(responseErrorTags("post", path, "404")).toContain(
				"@maple/http/errors/ScrapeTargetNotFoundError",
			)
			expect(responseErrorTags("post", path, "500")).toContain(
				"@maple/http/errors/ScrapeTargetEncryptionError",
			)
			expect(responseErrorTags("post", path, "502")).toContain(
				"@maple/http/errors/ScrapeTargetStoredConfigInvalidError",
			)
			expect(responseErrorTags("post", path, "503")).toContain(
				"@maple/http/errors/ScrapeTargetPersistenceError",
			)
			expect(responseErrorTags("post", path, "409")).toContain(
				"@maple/http/errors/ScrapeTargetLimitReachedError",
			)
		}
		expect(responseErrorTags("post", "/v2/scrape_targets", "409")).toContain(
			"@maple/http/errors/ScrapeTargetLimitReachedError",
		)
		expect(responseErrorTags("delete", "/v2/integrations/planetscale", "503")).toContain(
			"@maple/http/errors/ScrapeTargetPersistenceError",
		)
	})

	it("distinguishes malformed stored scrape targets from persistence outages", () => {
		for (const [method, path] of [
			["get", "/v2/scrape_targets"],
			["get", "/v2/scrape_targets/{id}"],
			["patch", "/v2/scrape_targets/{id}"],
		] as const) {
			expect(responseErrorTags(method, path, "502"), path).toContain(
				"@maple/http/errors/ScrapeTargetStoredConfigInvalidError",
			)
		}
		expect(operation("post", "/v2/scrape_targets").responses["502"]).toBeUndefined()
		expect(responseErrorTags("get", "/v2/integrations/planetscale", "502")).toContain(
			"@maple/http/errors/ScrapeTargetStoredConfigInvalidError",
		)
	})

	it("preserves warehouse failures on v2 read-model endpoints", () => {
		for (const [method, path] of [
			["get", "/v2/error_issues"],
			["get", "/v2/error_issues/{id}"],
			["get", "/v2/anomalies/incidents/{id}/timeseries"],
			["get", "/v2/users"],
			["get", "/v2/users/{user_id}/activity"],
		] as const) {
			expect(responseErrorTags(method, path, "429")).toContain(
				"@maple/http/errors/WarehouseQuotaExceededError",
			)
			expect(responseErrorTags(method, path, "503")).toContain(
				"@maple/http/errors/WarehouseUpstreamError",
			)
			const declaredTags = Arr.flatMap(
				Arr.filter(
					["400", "401", "403", "404", "409", "429", "500", "502", "503", "504"],
					(status) => operation(method, path).responses[status] !== undefined,
				),
				(status: string) => responseErrorTags(method, path, status),
			)
			expect(declaredTags, path).not.toContain(
				"@maple/http/errors/OrgClickHouseSettingsPersistenceError",
			)
			expect(declaredTags, path).not.toContain("@maple/http/errors/TinybirdOrgTokenConfigError")
			expect(declaredTags, path).not.toContain("@maple/http/errors/TinybirdOrgTokenMintError")
			expect(declaredTags, path).not.toContain("@maple/http/errors/WarehouseValidationError")
			expect(declaredTags, path).toContain("@maple/http/errors/WarehouseScopeError")
		}
		for (const path of ["/v2/alerts/rules/{id}/checks", "/v2/alerts/rules/{id}/checks/summary"]) {
			expect(responseErrorTags("get", path, "429")).toContain(
				"@maple/http/errors/WarehouseQuotaExceededError",
			)
			const declaredTags = Arr.flatMap(["500", "502", "503"], (status) =>
				responseErrorTags("get", path, status),
			)
			for (const impossibleRoutingTag of [
				"@maple/http/errors/OrgClickHouseSettingsPersistenceError",
				"@maple/http/errors/OrgClickHouseSettingsEncryptionError",
				"@maple/http/errors/OrgClickHouseSettingsStoredConfigInvalidError",
				"@maple/http/errors/TinybirdOrgTokenConfigError",
				"@maple/http/errors/TinybirdOrgTokenMintError",
			]) {
				expect(declaredTags, path).not.toContain(impossibleRoutingTag)
			}
		}
	})

	it("declares exact alert not-found and query-engine failures", () => {
		expect(responseErrorTags("post", "/v2/alerts/rules", "404")).toEqual([
			"@maple/http/errors/AlertRuleDestinationNotFoundError",
		])
		expect(responseErrorTags("get", "/v2/alerts/rules/{id}", "404")).toEqual([
			"@maple/http/errors/AlertRuleNotFoundError",
		])
		expect(responseErrorTags("patch", "/v2/alerts/rules/{id}", "404")).toEqual([
			"@maple/http/errors/AlertRuleNotFoundError",
			"@maple/http/errors/AlertRuleDestinationNotFoundError",
		])
		expect(responseErrorTags("post", "/v2/alerts/rules/test", "404")).toEqual([
			"@maple/http/errors/AlertRuleDestinationNotFoundError",
		])
		expect(responseErrorTags("get", "/v2/alerts/destinations/{id}", "404")).toEqual([
			"@maple/http/errors/AlertDestinationNotFoundError",
		])
		expect(responseErrorTags("get", "/v2/alerts/incidents/{id}", "404")).toEqual([
			"@maple/http/errors/AlertIncidentNotFoundError",
		])
		expect(responseErrorTags("post", "/v2/alerts/rules/preview", "502")).not.toContain(
			"@maple/http/errors/QueryEngineExecutionError",
		)
		expect(responseErrorTags("post", "/v2/alerts/rules/preview", "502")).not.toContain(
			"@maple/http/errors/AlertDeliveryError",
		)
		expect(responseErrorTags("post", "/v2/alerts/rules/preview", "504")).toContain(
			"@maple/http/errors/QueryEngineTimeoutError",
		)
		expect(responseErrorTags("post", "/v2/alerts/rules/preview", "500")).toContain(
			"@maple/http/errors/TinybirdOrgTokenConfigError",
		)
		for (const [method, path] of [
			["get", "/v2/alerts/rules"],
			["get", "/v2/alerts/rules/{id}"],
			["patch", "/v2/alerts/rules/{id}"],
			["delete", "/v2/alerts/destinations/{id}"],
		] as const) {
			expect(responseErrorTags(method, path, "500")).toContain(
				"@maple/http/errors/AlertRuleStoredConfigInvalidError",
			)
		}
	})

	it("distinguishes corrupt stored dashboards from persistence outages", () => {
		for (const [method, path] of [
			["get", "/v2/dashboards"],
			["get", "/v2/dashboards/{id}"],
			["patch", "/v2/dashboards/{id}"],
			["get", "/v2/dashboards/{id}/versions"],
			["get", "/v2/dashboards/{id}/versions/{version_id}"],
			["post", "/v2/dashboards/{id}/versions/{version_id}/restore"],
		] as const) {
			expect(responseErrorTags(method, path, "500"), path).toContain(
				"@maple/http/errors/DashboardStoredConfigInvalidError",
			)
		}

		for (const [method, path] of [
			["delete", "/v2/dashboards/{id}"],
			["post", "/v2/dashboards"],
			["post", "/v2/dashboards/import/grafana"],
			["post", "/v2/dashboards/import/perses"],
			["post", "/v2/dashboards/templates/{template_id}/instantiate"],
			["get", "/v2/dashboards/templates"],
			["post", "/v2/dashboards/templates/{template_id}/preview"],
		] as const) {
			const tags = Arr.flatMap(
				Arr.filter(Rec.keys(operation(method, path).responses), (status) => Number(status) >= 400),
				(status: string) => responseErrorTags(method, path, status),
			)
			expect(tags, path).not.toContain("@maple/http/errors/DashboardStoredConfigInvalidError")
		}
	})

	it("keeps automatic-investigation policy errors off manual endpoints", () => {
		for (const [method, path] of [
			["post", "/v2/investigations"],
			["post", "/v2/investigations/{id}/restart"],
		] as const) {
			const tags = Arr.flatMap(
				Arr.filter(Rec.keys(operation(method, path).responses), (status) => Number(status) >= 400),
				(status: string) => responseErrorTags(method, path, status),
			)
			for (const impossibleTag of [
				"@maple/http/investigations/InvestigationQuotaError",
				"@maple/http/investigations/InvestigationAutomationDisabledError",
				"@maple/http/investigations/InvestigationRejectedError",
			]) {
				expect(tags, path).not.toContain(impossibleTag)
			}
		}
	})

	it("preserves integration lookup failures on alert destination mutations", () => {
		for (const [method, path] of [
			["post", "/v2/alerts/destinations"],
			["patch", "/v2/alerts/destinations/{id}"],
		] as const) {
			expect(responseErrorTags(method, path, "401")).toContain(
				"@maple/http/errors/IntegrationsRevokedError",
			)
			expect(responseErrorTags(method, path, "409")).toContain(
				"@maple/http/errors/IntegrationsNotConnectedError",
			)
			expect(responseErrorTags(method, path, "502")).toContain(
				"@maple/http/errors/IntegrationsUpstreamError",
			)
		}
		expect(responseErrorTags("post", "/v2/alerts/destinations", "502")).not.toContain(
			"@maple/http/errors/AlertDeliveryError",
		)
	})

	it("declares exact alert-destination storage failures only where they can occur", () => {
		expect(responseErrorTags("post", "/v2/alerts/destinations", "500")).toContain(
			"@maple/http/errors/AlertDestinationEncryptionError",
		)
		for (const [method, path] of [
			["get", "/v2/alerts/destinations"],
			["get", "/v2/alerts/destinations/{id}"],
		] as const) {
			expect(responseErrorTags(method, path, "500")).toContain(
				"@maple/http/errors/AlertDestinationStoredConfigInvalidError",
			)
		}

		for (const [method, path] of [
			["patch", "/v2/alerts/destinations/{id}"],
			["post", "/v2/alerts/destinations/{id}/test"],
			["post", "/v2/alerts/rules/test"],
		] as const) {
			const tags = responseErrorTags(method, path, "500")
			expect(tags).toContain("@maple/http/errors/AlertDestinationDecryptionError")
			expect(tags).toContain("@maple/http/errors/AlertDestinationStoredConfigInvalidError")
		}

		for (const [method, path, tag] of [
			["post", "/v2/alerts/rules", "@maple/http/errors/AlertRuleStoredConfigInvalidError"],
			[
				"post",
				"/v2/alerts/destinations",
				"@maple/http/errors/AlertDestinationStoredConfigInvalidError",
			],
		] as const) {
			const tags = Arr.flatMap(
				Arr.filter(Rec.keys(operation(method, path).responses), (status) => Number(status) >= 400),
				(status: string) => responseErrorTags(method, path, status),
			)
			expect(tags, path).not.toContain(tag)
		}

		const previewTags = Arr.flatMap(
			Arr.filter(
				["400", "401", "403", "404", "409", "429", "500", "502", "503", "504"],
				(status) => operation("post", "/v2/alerts/rules/preview").responses[status] !== undefined,
			),
			(status: string) => responseErrorTags("post", "/v2/alerts/rules/preview", status),
		)
		expect(previewTags).not.toContain("@maple/http/errors/AlertPersistenceError")
		expect(previewTags).not.toContain("@maple/http/errors/AlertDestinationDecryptionError")
		expect(previewTags).not.toContain("@maple/http/errors/AlertDestinationStoredConfigInvalidError")
		const destinationTestTags = Arr.flatMap(
			Arr.filter(
				["400", "401", "403", "404", "409", "429", "500", "502", "503", "504"],
				(status) =>
					operation("post", "/v2/alerts/destinations/{id}/test").responses[status] !== undefined,
			),
			(status: string) => responseErrorTags("post", "/v2/alerts/destinations/{id}/test", status),
		)
		expect(destinationTestTags).not.toContain("@maple/http/errors/AlertValidationError")
	})

	it("distinguishes invalid email recipients from member-directory failures", () => {
		for (const [method, path] of [
			["post", "/v2/alerts/destinations"],
			["patch", "/v2/alerts/destinations/{id}"],
		] as const) {
			expect(responseErrorTags(method, path, "400")).toContain(
				"@maple/http/errors/AlertRecipientSelectionError",
			)
			expect(responseErrorTags(method, path, "500")).toContain(
				"@maple/http/errors/AlertMemberDirectoryNotConfiguredError",
			)
			expect(responseErrorTags(method, path, "503")).toContain(
				"@maple/http/errors/AlertMemberDirectoryUnavailableError",
			)
		}
	})

	it("generates syntactically valid examples for every public-ID primitive", () => {
		const publicIds = Arr.filter(
			Rec.toEntries(schemas),
			([name, component]) =>
				Str.startsWith("_maple_")(name) &&
				Str.includes("public object ID")(JSON.stringify(component)),
		)
		expect(publicIds.length).toBeGreaterThan(5)
		for (const [name, component] of publicIds) {
			const examples = Arr.flatMap(
				[component, ...(component.allOf ?? [])],
				(part) => part.examples ?? [],
			)
			expect(examples, `${name} has an example`).toHaveLength(1)
			expect(examples[0], `${name} has a valid prefixed base58 ID`).toMatch(
				/^[a-z]+_[1-9A-HJ-NP-Za-km-z]+$/,
			)
		}
	})

	it("does not advertise ignored list pagination on session-replay retrieve", () => {
		const parameters = decodeParameterNames(operation("get", "/v2/session_replays/{id}").parameters)
		expect(Arr.map(parameters, (parameter) => parameter.name).sort()).toEqual([
			"id",
			"window_end",
			"window_start",
		])
	})

	/**
	 * `Schema.optional(X)` is `optionalKey(UndefinedOr(X))`, and Effect's
	 * JSON-Schema renderer emits `{type: "null"}` for the `Undefined` keyword just
	 * as it does for `Null`. Left alone, every optional query parameter published
	 * `anyOf: [X, {type: "null"}]` while the decoder rejected a present `null`.
	 * `collapseQueryParameterNullBranches` removes that branch — see
	 * `openapi-nullable.ts` for why the collapse stops at query parameters.
	 */
	describe("nullable-union rendering", () => {
		const queryParameters = (): ReadonlyArray<GeneratedOpenApiObject> =>
			Arr.flatMap(Rec.values(paths), (item) =>
				Arr.flatMap(
					Arr.filter(
						Rec.toEntries(item as GeneratedOpenApiObject),
						([method]) => method !== "parameters",
					),
					([, operation]) =>
						((operation as GeneratedOpenApiObject).parameters ?? []).filter(
							(parameter: GeneratedOpenApiObject) => parameter.in === "query",
						),
				),
			)

		const hasNullBranch = (schema: GeneratedOpenApiObject): boolean => {
			const resolved = resolveSchema(schema)
			const members = resolved.anyOf as ReadonlyArray<GeneratedOpenApiObject> | undefined
			return (
				members !== undefined && Arr.some(members, (member) => resolveSchema(member).type === "null")
			)
		}

		it("publishes no query parameter that accepts null", () => {
			const parameters = queryParameters()
			expect(parameters.length).toBeGreaterThan(0)
			const nullable = Arr.map(
				Arr.filter(parameters, (parameter) =>
					hasNullBranch(parameter.schema as GeneratedOpenApiObject),
				),
				(parameter) => parameter.name as string,
			)
			expect(nullable).toEqual([])
		})

		/**
		 * The collapse is only sound while no query field is a real `Schema.NullOr`,
		 * which renders identically. This asserts it against the schema ASTs rather
		 * than the document, because the document cannot tell the two apart — that
		 * indistinguishability is exactly why the MCP-side blanket collapse could
		 * not be reused here.
		 */
		it("declares no genuinely nullable query field", () => {
			// SAFETY: `HttpApi` exposes no public reader for an endpoint's declared
			// schemas, so the walk is structural. Every read below is optional-chained
			// and the assertions are on the collected result, so a shape change in
			// Effect surfaces as an empty walk failing the paired parameter test above,
			// not as a throw here.
			const readGroups = (api: unknown): GeneratedOpenApiObject =>
				(api as GeneratedOpenApiObject).groups ?? {}
			const record = (value: unknown): GeneratedOpenApiObject => (value as GeneratedOpenApiObject) ?? {}

			const nullable: string[] = []
			for (const [groupName, group] of Rec.toEntries(readGroups(MapleApiV2))) {
				for (const [endpointName, endpoint] of Rec.toEntries(record(group).endpoints ?? {})) {
					const ast = record(endpoint).query?.ast
					for (const property of ast?.propertySignatures ?? []) {
						const type = record(property).type
						if (type?._tag !== "Union") continue
						if (type.types.some((member: GeneratedOpenApiObject) => member?._tag === "Null")) {
							nullable.push(`${groupName}.${endpointName}.${String(record(property).name)}`)
						}
					}
				}
			}
			expect(nullable).toEqual([])
		})

		it("keeps the parameter's own documentation when it drops the null branch", () => {
			const cursor = Option.getOrUndefined(
				Arr.findFirst(queryParameters(), (parameter) => parameter.name === "cursor"),
			)
			expect(cursor?.schema).toMatchObject({
				type: "string",
				title: "Cursor",
				examples: ["off_1k"],
			})
			expect(cursor?.required).toBe(false)
			expect(cursor?.schema.description).toContain("next_cursor")
		})

		/**
		 * The other half of the invariant: response and request-body fields declared
		 * `Schema.NullOr` really do carry `null`, so narrowing them the way the MCP
		 * registry narrows its tool inputs would publish a spec that rejects the
		 * server's own output.
		 */
		it("leaves genuinely nullable body and response fields alone", () => {
			for (const [schemaName, property] of [
				["ApiKey", "description"],
				["ApiKey", "revoked_at"],
				["ApiKey", "expires_at"],
				["ApiKeyList", "next_cursor"],
			] as const) {
				const field = (schemas[schemaName] as GeneratedOpenApiObject).properties[property]
				expect(hasNullBranch(field as GeneratedOpenApiObject), `${schemaName}.${property}`).toBe(true)
			}
		})

		it("carries no component left unreferenced by inlining a parameter schema", () => {
			const referenced = new Set<string>()
			const walk = (node: unknown): void => {
				if (Arr.isArray(node)) return Arr.forEach(node, walk)
				if (node === null || typeof node !== "object") return
				const object = node as GeneratedOpenApiObject
				const ref = object.$ref as string | undefined
				if (ref !== undefined) {
					const name = Str.slice(afterLastSlash(ref))(ref)
					if (!referenced.has(name)) {
						referenced.add(name)
						walk(schemas[name])
					}
				}
				Arr.forEach(Rec.values(object), walk)
			}
			walk(spec.paths)
			expect(Arr.filter(Rec.keys(schemas), (name) => !referenced.has(name))).toEqual([])
		})
	})

	it("documents every static error policy field as a literal", () => {
		const notFound = schemas["ApiKeyNotFoundError"]
		const properties = notFound.properties.error.properties
		for (const field of ["_tag", "type", "code", "title", "message", "retryable", "recovery"]) {
			expect(properties[field].enum, field).toHaveLength(1)
		}
	})
})
