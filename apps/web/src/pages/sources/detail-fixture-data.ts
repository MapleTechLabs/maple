/** Fixture sources for `/sources/$sourceId`, one per kind the page draws, and the retention policy. */
import {
	AwsConnectionPublicId,
	ScrapeTargetPublicId,
	SourcePublicId,
	V2RetentionPolicy,
	V2SourceUsage,
} from "@maple/domain/http/v2"
import { Schema } from "effect"
import { RECEIVING } from "../integrations/providers/aws-states"
import { TARGET_DOWN } from "../integrations/providers/prometheus-states"
import { DEFAULT_SOURCE, fixtureSource, sourceHealth, SOURCE_USAGE } from "./fixture-data"

export { DEFAULT_SOURCE, SOURCE_USAGE }

/** A token source with every rule set. */
export const RULED = fixtureSource(2, {
	name: "Checkout API",
	description: "Payments and the cart",
	allowed_signals: ["traces", "logs"],
	rate_limit_rps: 200,
	expires_at: "2026-12-06T12:00:00.000Z",
	resource_attributes: [
		{ key: "deployment.environment", value: "production", mode: "set" },
		{ key: "service.namespace", value: "shop", mode: "default" },
	],
})

export const PAUSED = fixtureSource(5, {
	name: "Billing worker",
	platform: "python",
	key_prefix: "maple_src_Bw22p",
	status: "paused",
	paused_at: "2026-11-06T09:00:00.000Z",
	paused_until: "2026-11-06T15:00:00.000Z",
	health: sourceHealth("paused", "2026-11-06T09:00:00.000Z"),
})

export const EXPIRED = fixtureSource(12, {
	name: "Old exporter",
	status: "expired",
	expires_at: "2026-11-04T12:00:00.000Z",
	health: sourceHealth("disconnected", "2026-11-04T11:00:00.000Z"),
})

export const REFUSED = fixtureSource(13, {
	name: "Edge proxy",
	platform: "go",
	health: sourceHealth("failing", "2026-11-06T10:00:00.000Z", {
		problem: "The gateway refused 412 requests over the rate limit in the last hour.",
	}),
})

/** A source an OpenTelemetry Collector sends to: its Setup tab has the Collector config. */
export const COLLECTOR = fixtureSource(14, {
	name: "Edge collector",
	platform: "opentelemetry",
	key_prefix: "maple_src_Ec47t",
})

export const KUBERNETES = fixtureSource(4, {
	name: "prod-eu cluster",
	platform: "kubernetes",
	key_prefix: "maple_src_Kd81x",
})

export const CLOUDFLARE = fixtureSource(7, {
	name: "Cloudflare",
	platform: "cloudflare",
	kind: "integration",
	key_prefix: null,
	health: sourceHealth("healthy", "2026-11-06T11:55:00.000Z", { resources: { total: 6, unhealthy: 1 } }),
})

export const GITHUB = fixtureSource(9, {
	name: "GitHub maple-dev",
	platform: "github",
	kind: "integration",
	key_prefix: null,
	status: "paused",
	paused_at: "2026-11-06T09:00:00.000Z",
	health: sourceHealth("paused", "2026-11-06T09:00:00.000Z"),
})

export const PROMETHEUS = fixtureSource(10, {
	name: "redis.internal:9121",
	platform: "prometheus",
	kind: "integration",
	key_prefix: null,
	integration_id: Schema.encodeSync(ScrapeTargetPublicId)(TARGET_DOWN.id),
	health: sourceHealth("failing", "2026-11-06T09:12:00.000Z", {
		problem: "The endpoint answered 503 Service Unavailable.",
	}),
})

export const AWS = fixtureSource(8, {
	name: "AWS 210987654321",
	platform: "aws",
	kind: "integration",
	key_prefix: null,
	integration_id: Schema.encodeSync(AwsConnectionPublicId)(RECEIVING.id),
})

export const DETAIL_SOURCES = [
	DEFAULT_SOURCE,
	RULED,
	PAUSED,
	EXPIRED,
	REFUSED,
	KUBERNETES,
	COLLECTOR,
	CLOUDFLARE,
	GITHUB,
	PROMETHEUS,
	AWS,
]

/** No volume in the window. */
export const EMPTY_USAGE = Schema.decodeSync(V2SourceUsage)({
	object: "source_usage",
	window_start: "2026-11-05T13:00:00.000Z",
	window_end: "2026-11-06T12:00:00.000Z",
	buckets: [],
})

const DEFAULTS = { traces: 30, logs: 30, metrics: 90, sessions: 30, events: 365, profiles: 14 }
const NOTHING_SET = { traces: null, logs: null, metrics: null, sessions: null, events: null, profiles: null }

/** The org keeps logs 90 days; `RULED` keeps its traces 7. */
export const RETENTION = Schema.decodeSync(V2RetentionPolicy)({
	object: "retention_policy",
	storage: "managed",
	periods: [3, 7, 14, 30, 60, 90, 180, 365, 730],
	defaults: DEFAULTS,
	organization: { set: { ...NOTHING_SET, logs: 90 }, days: { ...DEFAULTS, logs: 90 } },
	read_horizon_days: { ...DEFAULTS, logs: 90 },
	sources: [
		{
			source_id: Schema.encodeSync(SourcePublicId)(RULED.id),
			set: { ...NOTHING_SET, traces: 7 },
			days: { ...DEFAULTS, logs: 90, traces: 7 },
		},
	],
})

export const OWN_WAREHOUSE = Schema.decodeSync(V2RetentionPolicy)({
	...Schema.encodeSync(V2RetentionPolicy)(RETENTION),
	storage: "own_warehouse",
})
