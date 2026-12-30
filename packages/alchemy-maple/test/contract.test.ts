/**
 * Contract tests: the provider's hand-written wire bodies/decoders must stay
 * compatible with the real `@maple/domain` v2 schemas (dev-only dependency —
 * never shipped). If a v2 schema changes shape, these fail in CI.
 */
import { describe, expect, it } from "vitest"
import { Effect, Redacted, Schema } from "effect"
import { ApiKeyNotFoundError } from "@maple/domain/http/api-keys"
import { AlertDestinationNotFoundError, AlertRuleNotFoundError } from "@maple/domain/http/alerts"
import type {
	AlertMaintenanceWindowNotFoundError,
	EscalationChainNotFoundError,
	IngestAttributeMappingNotFoundError,
	IngestRuleNotFoundError,
	OnCallScheduleNotFoundError,
	ScrapeTargetNotFoundError,
	SloNotFoundError,
	SourceNotFoundError,
} from "@maple/domain/http"
import { DashboardNotFoundError } from "@maple/domain/http/dashboards"
import { PublicHttpErrorBodySchema, type AnyPublicHttpErrorBody } from "@maple/domain/http/error-policy"
import {
	V2AlertDestinationCreateParams,
	V2AlertRuleCreateParams,
	V2ApiKeyCreateParams,
	V2InvalidRequest,
	V2DashboardCreateParams,
	StatusPageConfig,
	V2UptimeMonitorCreateParams,
	V2AlertMaintenanceWindowCreateParams,
	V2AttributeMappingCreateParams,
	V2EscalationChainCreateParams,
	V2IngestRuleCreateParams,
	V2OnCallScheduleCreateParams,
	V2ScrapeTargetCreateParams,
	V2SloCreateParams,
	V2SourceCreateParams,
} from "@maple/domain/http/v2"
import { _alertDestinationCreateBody } from "../src/AlertDestination"
import { _alertRuleCreateBody } from "../src/AlertRule"
import { _apiKeyCreateBody } from "../src/ApiKey"
import { _dashboardCreateBody } from "../src/Dashboard"
import { _statusPageConfigBody } from "../src/StatusPage"
import { _uptimeMonitorCreateBody } from "../src/UptimeMonitor"
import { _attributeMappingCreateBody } from "../src/AttributeMapping"
import { _escalationChainCreateBody } from "../src/EscalationChain"
import { _ingestRuleCreateBody } from "../src/IngestRule"
import { _maintenanceWindowCreateBody } from "../src/MaintenanceWindow"
import { _onCallScheduleCreateBody } from "../src/OnCallSchedule"
import { _scrapeTargetCreateBody } from "../src/ScrapeTarget"
import { _sloCreateBody } from "../src/Slo"
import { _sourceCreateBody } from "../src/Source"
import { DashboardData, DashboardWidget } from "../src/DashboardData"
import { MapleErrorTags, MaplePublicErrorBodySchema, type MaplePublicErrorBody } from "../src/errors"

const _clientErrorBodySatisfiesDomain = (body: MaplePublicErrorBody): AnyPublicHttpErrorBody => body

const _apiKeyNotFoundTag: ApiKeyNotFoundError["_tag"] = MapleErrorTags.apiKeyNotFound
const _dashboardNotFoundTag: DashboardNotFoundError["_tag"] = MapleErrorTags.dashboardNotFound
const _alertRuleNotFoundTag: AlertRuleNotFoundError["_tag"] = MapleErrorTags.alertRuleNotFound
const _alertDestinationNotFoundTag: AlertDestinationNotFoundError["_tag"] =
	MapleErrorTags.alertDestinationNotFound

const _sloNotFoundTag: SloNotFoundError["_tag"] = MapleErrorTags.sloNotFound
const _escalationChainNotFoundTag: EscalationChainNotFoundError["_tag"] =
	MapleErrorTags.escalationChainNotFound
const _onCallScheduleNotFoundTag: OnCallScheduleNotFoundError["_tag"] = MapleErrorTags.onCallScheduleNotFound
const _maintenanceWindowNotFoundTag: AlertMaintenanceWindowNotFoundError["_tag"] =
	MapleErrorTags.maintenanceWindowNotFound
const _ingestRuleNotFoundTag: IngestRuleNotFoundError["_tag"] = MapleErrorTags.ingestRuleNotFound
const _attributeMappingNotFoundTag: IngestAttributeMappingNotFoundError["_tag"] =
	MapleErrorTags.attributeMappingNotFound
const _sourceNotFoundTag: SourceNotFoundError["_tag"] = MapleErrorTags.sourceNotFound
const _scrapeTargetNotFoundTag: ScrapeTargetNotFoundError["_tag"] = MapleErrorTags.scrapeTargetNotFound

const decodes = <S extends Schema.Codec<unknown, unknown>>(schema: S, wire: unknown) =>
	Effect.runSync(Schema.decodeUnknownEffect(schema)(wire).pipe(Effect.asVoid))

describe("provider request bodies decode against the real v2 create-param schemas", () => {
	it("exposes native dashboard data and rejects malformed widget discriminants", () => {
		{
			const data: DashboardData = {
				name: "Native dashboard",
				refresh_interval_seconds: 300,
				widgets: [
					{
						id: "sql",
						visualization: "table",
						data_source: {
							kind: "raw_sql",
							sql: "SELECT 1 WHERE $__orgFilter",
						},
						display: {},
						layout: { x: 0, y: 0, w: 6, h: 4 },
					},
					{
						id: "query",
						visualization: "chart",
						data_source: {
							kind: "query",
							result_shape: "timeseries",
							queries: [
								{ id: "a", name: "Requests", aggregation: "count", data_source: "traces" },
							],
						},
						display: {},
						layout: { x: 6, y: 0, w: 6, h: 4 },
					},
					{
						id: "static",
						visualization: "markdown",
						data_source: { kind: "static" },
						display: { markdown: { content: "Health" } },
						layout: { x: 0, y: 4, w: 6, h: 4 },
					},
					{
						id: "route",
						visualization: "stat",
						data_source: {
							kind: "route",
							endpoint: "service_overview",
							params: { service_name: "api" },
						},
						display: {},
						layout: { x: 6, y: 4, w: 6, h: 4 },
					},
				],
				variables: [{ name: "service", type: "query", source: { kind: "facet", facet: "service" } }],
			}
			expect.soft(Schema.decodeSync(DashboardData)(data)).toEqual(data)
			expect
				.soft(
					Schema.encodeSync(V2DashboardCreateParams)(
						Schema.decodeSync(V2DashboardCreateParams)(data),
					),
				)
				.toEqual(data)
			expect
				.soft(Schema.is(DashboardWidget)({ ...data.widgets?.[0], visualization: "timeseries" }))
				.toBe(false)
			expect
				.soft(
					Schema.is(DashboardWidget)({
						...data.widgets?.[1],
						data_source: {
							kind: "query",
							result_shape: "timeseries",
							queries: [{ garbage: true }],
						},
					}),
				)
				.toBe(false)
			expect
				.soft(Schema.is(DashboardWidget)({ ...data.widgets?.[0], data_source: { kind: "raw_sql" } }))
				.toBe(false)
		}
		{
			// public error body
			const body = V2InvalidRequest.make().error
			expect(() => decodes(PublicHttpErrorBodySchema, body)).not.toThrow()
			expect(() => decodes(MaplePublicErrorBodySchema, body)).not.toThrow()
		}
		{
			// dashboard create body
			const body = _dashboardCreateBody({
				name: "Service health",
				description: "Golden signals",
				tags: ["golden"],
				time_range: { type: "relative", value: "12h" },
				refresh_interval_seconds: 60,
				widgets: [
					{
						id: "w1",
						// A line chart persists as `chart` + a `chartId`; `timeseries` was
						// never a real `visualization`, it just went unnoticed while the
						// field was an open string.
						visualization: "chart",
						// Schema v3's native discriminated data-source representation.
						data_source: { kind: "query", result_shape: "timeseries", queries: [] },
						display: { title: "Throughput" },
						layout: { x: 0, y: 0, w: 6, h: 4 },
					},
					{
						id: "w2",
						visualization: "chart",
						// The other arm the provider realistically emits, and the one that
						// carries `granularity_seconds` now that there is no params bag.
						data_source: {
							kind: "raw_sql",
							sql: "SELECT 1 WHERE $__orgFilter",
							granularity_seconds: 60,
						},
						display: { title: "Raw" },
						layout: { x: 6, y: 0, w: 6, h: 4 },
					},
				],
				variables: [{ name: "service", type: "textbox" }],
			})
			expect(() => decodes(V2DashboardCreateParams, body)).not.toThrow()
		}
	})

	it("alert destination create bodies (declarative channel subset)", () => {
		{
			const bodies = [
				_alertDestinationCreateBody({ type: "pagerduty", name: "PD", integration_key: "key" }),
				_alertDestinationCreateBody({
					type: "webhook",
					name: "Hook",
					url: "https://example.com/hooks/maple",
					signing_secret: "shh",
				}),
				_alertDestinationCreateBody({
					type: "discord",
					name: "Discord",
					webhook_url: "https://discord.com/api/webhooks/x",
				}),
				_alertDestinationCreateBody({
					type: "telegram",
					name: "Telegram",
					bot_token: "123456789:AAHqwertyuiopasdfghjklzxcvbnm123456",
					chat_id: "-1001234567890",
				}),
				_alertDestinationCreateBody({
					type: "email",
					name: "Email",
					member_user_ids: ["user_2Nk8mXqPfR3yZ1aB4cD5eF6g"],
				}),
			]
			for (const body of bodies) {
				expect(() => decodes(V2AlertDestinationCreateParams, body)).not.toThrow()
			}
		}
		{
			// alert rule create body
			const body = _alertRuleCreateBody({
				name: "Checkout error rate",
				severity: "critical",
				signal_type: "error_rate",
				comparator: "gt",
				threshold: 0.05,
				window_minutes: 5,
				destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
				service_names: ["checkout"],
				tags: ["payments"],
				minimum_sample_count: 50,
			})
			expect(() => decodes(V2AlertRuleCreateParams, body)).not.toThrow()
		}
		{
			// api key create body
			const body = _apiKeyCreateBody({
				name: "ci-pipeline",
				description: "Publishes deploys",
				scopes: ["dashboards:write", "alerts:read"],
				kind: "standard",
				expires_in_seconds: 7_776_000,
			})
			expect(() => decodes(V2ApiKeyCreateParams, body)).not.toThrow()
		}
		{
			// uptime monitor create bodies
			const bodies = [
				_uptimeMonitorCreateBody({
					name: "API health",
					config: {
						type: "http",
						url: "https://api.example.com/health",
						method: "GET",
					},
					interval_seconds: 60,
					destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
				}),
				_uptimeMonitorCreateBody({
					name: "Nightly backup",
					config: {
						type: "heartbeat",
						schedule: { type: "interval", seconds: 86400 },
						grace_seconds: 600,
					},
				}),
			]
			for (const body of bodies) {
				expect(() => decodes(V2UptimeMonitorCreateParams, body)).not.toThrow()
			}
		}
	})

	it("create bodies of the single-document resources", () => {
		const cases = [
			[
				V2AttributeMappingCreateParams,
				_attributeMappingCreateBody({
					name: "Tenant",
					source_context: "span",
					source_key: "tenant",
					target_key: "tenant.id",
					operation: "move",
				}),
			],
			[
				V2EscalationChainCreateParams,
				_escalationChainCreateBody({
					name: "Checkout",
					steps: [
						{
							targets: [{ type: "schedule", schedule_id: "onc_cTp8s4DaBKsNmcma6yJGSn" }],
							wait_minutes: 10,
						},
						{
							targets: [
								{ type: "destination", destination_id: "dest_aMadCYFsFjn8nerC3aEWyG" },
								{ type: "user", user_id: "user_2abc" },
							],
							wait_minutes: 15,
						},
					],
					repeat_count: 1,
				}),
			],
			[
				V2IngestRuleCreateParams,
				_ingestRuleCreateBody({
					name: "Redact emails",
					signals: ["logs", "traces"],
					conditions: [{ field: "attribute", key: "team", op: "in", values: ["a", "b"] }],
					action: {
						type: "redact",
						keys: ["*password*"],
						detectors: ["email"],
						patterns: [],
						scopes: ["attributes", "body"],
						method: "mask",
					},
				}),
			],
			[
				V2IngestRuleCreateParams,
				_ingestRuleCreateBody({
					name: "Parse JSON",
					signals: ["logs"],
					action: { type: "parse", steps: [{ type: "json", source: "body" }] },
				}),
			],
			[
				V2AlertMaintenanceWindowCreateParams,
				_maintenanceWindowCreateBody({
					name: "Database",
					matchers: { services: ["postgres"] },
					schedule: {
						type: "weekly",
						time_zone: "Europe/Berlin",
						days: ["sat"],
						start_time: "02:00",
						duration_minutes: 90,
					},
				}),
			],
			[
				V2OnCallScheduleCreateParams,
				_onCallScheduleCreateBody({
					name: "Checkout",
					time_zone: "Europe/Berlin",
					layers: [
						{
							name: "Primary",
							participants: ["user_2abc"],
							rotation: { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" },
							starts_at: "2027-01-04T08:00:00Z",
							restrictions: [{ weekdays: ["mon"], start_time: "18:00", end_time: "08:00" }],
						},
					],
				}),
			],
			[
				V2ScrapeTargetCreateParams,
				_scrapeTargetCreateBody({
					name: "node-exporter",
					url: "https://metrics.example.com/metrics",
					target_type: "prometheus",
					auth_type: "bearer",
					auth_credentials: Redacted.make("t0ken"),
					scrape_interval_seconds: 30,
				}),
			],
			[
				V2SloCreateParams,
				_sloCreateBody({
					name: "Checkout",
					service_name: "checkout",
					sli: { type: "latency", threshold_ms: 250 },
					target_percent: 99.9,
					window_days: 28,
					alerting: { critical_destination_ids: ["dest_aMadCYFsFjn8nerC3aEWyG"] },
				}),
			],
			[
				V2SourceCreateParams,
				_sourceCreateBody({
					name: "Checkout",
					platform: "nodejs",
					allowed_signals: ["traces", "sessions"],
					rate_limit_rps: 500,
					resource_attributes: [{ key: "team", value: "checkout", mode: "set" }],
					expires_at: "2027-06-01T00:00:00Z",
				}),
			],
			[
				V2AlertDestinationCreateParams,
				_alertDestinationCreateBody({
					type: "chat",
					name: "Alerts channel",
					workspace_id: "4f9d1a7e-0c1b-4a57-9a43-2f1f9ad0c111",
					channel_id: "C123",
				}),
			],
			[
				V2AlertRuleCreateParams,
				_alertRuleCreateBody({
					name: "Checkout error rate",
					signal_type: "error_rate",
					comparator: "gt",
					window_minutes: 5,
					environments: ["production"],
					evaluation_interval_minutes: 5,
					breaches_out_of: 5,
					thresholds: [
						{
							severity: "critical",
							value: 0.05,
							destination_ids: [],
							escalation_chain_id: "esc_gQtGH2s65G6a7sJmuayXL6",
						},
					],
				}),
			],
		] as const
		for (const [schema, body] of cases) {
			expect
				.soft(() => Schema.decodeUnknownSync(schema)(body, { onExcessProperty: "error" }))
				.not.toThrow()
		}
	})

	it("status page config body", () => {
		const body = _statusPageConfigBody(
			{
				name: "Acme Status",
				slug: "acme-status",
				description: "Live status",
				support_url: "https://acme.example/support",
				show_powered_by: false,
				auto_incidents: "draft",
				auto_incident_template: { title: "{component} is unavailable", delay_minutes: 5 },
				visibility: "public",
				theme: { preset: "midnight", accent: "#a5b4fc" },
				components: [
					{
						name: "API",
						monitor_id: "upm_YofPTrK9782DWwcnXhpcCw",
						manual_status: "degraded",
					},
					{ name: "Docs", group: "Websites", show_uptime: false },
				],
				password: "correct horse battery",
				custom_domain: "status.acme.com",
			},
			{
				version: "v1",
				name: "Acme Status",
				slug: "acme-status",
				components: [
					{
						id: "stc_YofPTrK9782DWwcnXhpcCw",
						name: "Docs",
						manual_status: null,
					},
				],
			},
		)
		// The apply refuses keys the document does not define, so nothing else may leak in.
		expect(() =>
			Schema.decodeUnknownSync(StatusPageConfig)(body, {
				onExcessProperty: "error",
			}),
		).not.toThrow()
	})
})
