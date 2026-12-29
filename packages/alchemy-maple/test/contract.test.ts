/**
 * Contract tests: the provider's hand-written wire bodies/decoders must stay
 * compatible with the real `@maple/domain` v2 schemas (dev-only dependency —
 * never shipped). If a v2 schema changes shape, these fail in CI.
 */
import { describe, expect, it } from "vitest"
import { Effect, Schema } from "effect"
import { ApiKeyNotFoundError } from "@maple/domain/http/api-keys"
import { AlertDestinationNotFoundError, AlertRuleNotFoundError } from "@maple/domain/http/alerts"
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
} from "@maple/domain/http/v2"
import { _alertDestinationCreateBody } from "../src/AlertDestination"
import { _alertRuleCreateBody } from "../src/AlertRule"
import { _apiKeyCreateBody } from "../src/ApiKey"
import { _dashboardCreateBody } from "../src/Dashboard"
import { _statusPageConfigBody } from "../src/StatusPage"
import { _uptimeMonitorCreateBody } from "../src/UptimeMonitor"
import { DashboardData, DashboardWidget } from "../src/DashboardData"
import { MapleErrorTags, MaplePublicErrorBodySchema, type MaplePublicErrorBody } from "../src/errors"

const _clientErrorBodySatisfiesDomain = (body: MaplePublicErrorBody): AnyPublicHttpErrorBody => body

const _apiKeyNotFoundTag: ApiKeyNotFoundError["_tag"] = MapleErrorTags.apiKeyNotFound
const _dashboardNotFoundTag: DashboardNotFoundError["_tag"] = MapleErrorTags.dashboardNotFound
const _alertRuleNotFoundTag: AlertRuleNotFoundError["_tag"] = MapleErrorTags.alertRuleNotFound
const _alertDestinationNotFoundTag: AlertDestinationNotFoundError["_tag"] =
	MapleErrorTags.alertDestinationNotFound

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
