/** Fixture sources in mixed health states, their volumes and one source's hourly usage: tests and lab. */
import {
	encodePublicId,
	PublicIdPrefixes,
	SourcePublicId,
	V2Source,
	V2SourceUsage,
	V2SourceUsageSummary,
} from "@maple/domain/http/v2"
import { Number as Num, DateTime, Array as Arr, Schema, String as Str } from "effect"

/** The fixtures' clock: 2026-11-06 12:00 UTC. */
export const SOURCES_NOW = Date.UTC(2026, 10, 6, 12)

export const encodedSource = (
	index: number,
	fields: Readonly<Record<string, unknown>>,
): typeof V2Source.Encoded => ({
	id: encodePublicId(
		PublicIdPrefixes.source,
		`0199a0e1-0000-7000-8000-${Str.padStart(12, "0")(String(index))}`,
	),
	object: "source",
	name: `Source ${index}`,
	description: null,
	platform: "nodejs",
	kind: "token",
	is_default: false,
	key_prefix: "maple_src_Q7xZa",
	integration_id: null,
	status: "active",
	allowed_signals: null,
	rate_limit_rps: null,
	resource_attributes: [],
	expires_at: null,
	paused_at: null,
	paused_until: null,
	last_used_at: "2026-11-06T11:58:00.000Z",
	rolled_at: null,
	created_at: "2026-10-01T12:00:00.000Z",
	updated_at: "2026-10-01T12:00:00.000Z",
	health: {
		status: "healthy",
		last_data_at: "2026-11-06T11:58:00.000Z",
		problem: null,
		resources: null,
	},
	...fields,
})

export const fixtureSource = (index: number, fields: Readonly<Record<string, unknown>> = {}): V2Source =>
	Schema.decodeSync(V2Source)(encodedSource(index, fields))

export const sourceHealth = (
	status: string,
	lastDataAt: string | null,
	extra: Readonly<Record<string, unknown>> = {},
) => ({ status, last_data_at: lastDataAt, problem: null, resources: null, ...extra })

export const DEFAULT_SOURCE = fixtureSource(1, {
	name: "Default",
	platform: "opentelemetry",
	kind: "default",
	is_default: true,
	key_prefix: null,
})

export const CHECKOUT = fixtureSource(2, { name: "Checkout API" })

/** The paused row, whose Resume the list offers. */
export const BILLING = fixtureSource(5, {
	name: "Billing worker",
	platform: "python",
	key_prefix: "maple_src_Bw22p",
	status: "paused",
	paused_at: "2026-11-06T09:00:00.000Z",
	health: sourceHealth("paused", "2026-11-06T09:00:00.000Z"),
})

export const SOURCES: ReadonlyArray<V2Source> = [
	DEFAULT_SOURCE,
	CHECKOUT,
	fixtureSource(3, { name: "Web storefront", platform: "browser", key_prefix: "maple_src_Lp3Rb" }),
	fixtureSource(4, {
		name: "prod-eu cluster",
		platform: "kubernetes",
		key_prefix: "maple_src_Kd81x",
		health: sourceHealth("stale", "2026-11-06T08:50:00.000Z"),
	}),
	BILLING,
	fixtureSource(6, {
		name: "Staging API",
		platform: "go",
		key_prefix: "maple_src_St9aa",
		last_used_at: null,
		created_at: "2026-11-04T12:00:00.000Z",
		health: sourceHealth("pending", null),
	}),
	fixtureSource(7, {
		name: "Cloudflare",
		platform: "cloudflare",
		kind: "integration",
		key_prefix: null,
		health: sourceHealth("healthy", "2026-11-06T11:55:00.000Z", {
			resources: { total: 6, unhealthy: 0 },
		}),
	}),
	fixtureSource(8, {
		name: "AWS 4821-prod",
		platform: "aws",
		kind: "integration",
		key_prefix: null,
		health: sourceHealth("failing", "2026-11-06T06:30:00.000Z", {
			problem: "The role can no longer be assumed (AccessDenied).",
		}),
	}),
	fixtureSource(9, {
		name: "GitHub maple-dev",
		platform: "github",
		kind: "integration",
		key_prefix: null,
		health: sourceHealth("stale", "2026-11-06T10:00:00.000Z", { resources: { total: 14, unhealthy: 2 } }),
	}),
	fixtureSource(10, {
		name: "redis.internal:9121",
		platform: "prometheus",
		kind: "integration",
		key_prefix: null,
		health: sourceHealth("failing", "2026-11-06T09:12:00.000Z", {
			problem: "The endpoint answered 503 Service Unavailable.",
		}),
	}),
	fixtureSource(11, {
		name: "node-exporter.internal:9100",
		platform: "prometheus",
		kind: "integration",
		key_prefix: null,
		health: sourceHealth("healthy", "2026-11-06T11:59:00.000Z"),
	}),
]

const encodeSourceId = Schema.encodeSync(SourcePublicId)

/** Megabytes stored in the last 24 hours, in `SOURCES` order. */
const VOLUME_MB = [61, 640, 410, 290, 48, 0, 912, 310, 22]

export const SOURCES_SUMMARY = Schema.decodeSync(V2SourceUsageSummary)({
	object: "source_usage_summary",
	window_start: "2026-11-05T13:00:00.000Z",
	window_end: "2026-11-06T12:00:00.000Z",
	data: Arr.map(SOURCES, (row, index) => {
		const megabytes = VOLUME_MB[index] ?? 0
		return {
			source_id: encodeSourceId(row.id),
			spans: Num.multiply(megabytes, 780),
			logs: Num.multiply(megabytes, 210),
			metrics: megabytes === 0 ? 0 : 14_400,
			bytes: Num.multiply(megabytes, 1_000_000),
		}
	}),
})

/** The Checkout source's hourly volume over the last day. */
export const SOURCE_USAGE = Schema.decodeSync(V2SourceUsage)({
	object: "source_usage",
	window_start: "2026-11-05T13:00:00.000Z",
	window_end: "2026-11-06T12:00:00.000Z",
	buckets: Arr.map(Arr.range(0, 23), (hour) => ({
		hour: DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 10, 5, Num.sum(13, hour)))),
		spans: Num.sum(4_000, Num.remainder(Num.multiply(hour, 937), 2_500)),
		logs: Num.sum(1_200, Num.remainder(Num.multiply(hour, 421), 900)),
		metrics: 600,
		bytes: Num.sum(2_400_000, Num.remainder(Num.multiply(hour, 91_000), 800_000)),
	})),
})
