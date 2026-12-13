import { assert, describe, it } from "@effect/vitest"
import { MetricName } from "@maple/domain"
import { QueryEngineExecuteRequest, type QuerySpec } from "@maple/domain/query-engine"
import { parseWarehouseDateTime } from "@maple/query-engine"
import {
	blobCacheOptions as options,
	bucketCacheIdentity,
	selectQueryCachePath as select,
} from "./query-cache-policy"

const window = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 01:00:00" }
const now = Date.UTC(2026, 0, 1, 1)
const traces = { kind: "timeseries", source: "traces", metric: "count" } as const
const logs = { kind: "timeseries", source: "logs", metric: "count" } as const
const count = { kind: "count", source: "logs" } as const
const request = (query: QuerySpec, range = window) => new QueryEngineExecuteRequest({ ...range, query })

const selectQueryCachePath = (
	{ query, startTime, endTime }: Pick<QueryEngineExecuteRequest, "query" | "startTime" | "endTime">,
	enabled: boolean,
) =>
	select(
		query,
		{ startMs: parseWarehouseDateTime(startTime), endMs: parseWarehouseDateTime(endTime) },
		enabled,
	)
const blobCacheOptions = (org: string, scope: string, input: QueryEngineExecuteRequest, nowMs: number) => {
	const plan = selectQueryCachePath(input, false)
	assert.ok(plan.kind === "blob")
	return options(org, scope, input, nowMs, plan)
}

describe("selectQueryCachePath", () => {
	it("reports disabled caching for an ordinary timeseries", () => {
		assert.deepStrictEqual(selectQueryCachePath(request(traces), false), {
			kind: "blob",
			reason: "bucket_cache_disabled",
		})
	})

	it("uses the whole result for a non-timeseries query", () => {
		assert.deepStrictEqual(selectQueryCachePath(request(count), true), {
			kind: "blob",
			reason: "not_timeseries",
		})
	})

	it("keeps rankings on exact windows even when bucket caching is disabled", () => {
		const input = request({ ...traces, groupBy: ["service"], seriesLimit: 1 })
		assert.deepStrictEqual(selectQueryCachePath(input, false), {
			kind: "blob",
			reason: "series_limit",
			endMs: now,
		})
	})

	it("switches at exactly one full bucket", () => {
		const query = { ...traces, bucketSeconds: 300 }
		const planFor = (endTime: string) => selectQueryCachePath({ ...window, query, endTime }, true)
		assert.deepStrictEqual(planFor("2026-01-01 00:04:59.999"), {
			kind: "blob",
			reason: "range_below_one_bucket",
		})
		assert.deepStrictEqual(planFor("2026-01-01 00:05:00"), {
			kind: "bucket",
			startMs: Date.UTC(2026, 0, 1),
			endMs: Date.UTC(2026, 0, 1, 0, 5),
			query,
		})
	})

	it("pins the step calculated for the full range on unregistered queries", () => {
		const input = request(traces, { ...window, endTime: "2026-01-02 00:00:00" })
		const plan = selectQueryCachePath(input, true)
		assert.ok(plan.kind === "bucket")
		assert.deepStrictEqual(plan.query, { ...traces, bucketSeconds: 900 })
		assert.deepStrictEqual(bucketCacheIdentity(input, plan), plan.query)
	})
})

describe("registry cache identity", () => {
	const bucketKey = (input: QueryEngineExecuteRequest) => {
		const plan = selectQueryCachePath(input, true)
		assert.ok(plan.kind === "bucket")
		return bucketCacheIdentity(input, plan)
	}

	it("shares log buckets across sliding windows while separating filters", () => {
		const first = bucketKey(request(logs))
		assert.include(first, { definition: "logsTimeseries", revision: 1 })
		assert.deepStrictEqual(first, bucketKey(request(logs, { ...window, endTime: "2026-01-01 01:05:00" })))
		assert.notDeepEqual(first, bucketKey(request({ ...logs, filters: { search: "timeout" } })))
	})

	it("keeps product-event metrics distinct", () => {
		const events = { kind: "timeseries", source: "product_events" } as const
		const users = bucketKey(request({ ...events, metric: "users" }))
		assert.include(users, { definition: "productEventsTimeseries" })
		assert.notDeepEqual(users, bucketKey(request({ ...events, metric: "count" })))
	})

	it("uses the registry fallback TTL and the full window when a series needs a blob", () => {
		const first = blobCacheOptions("org", "all", request(logs), now)
		const second = blobCacheOptions(
			"org",
			"all",
			request(logs, { ...window, endTime: "2026-01-01 01:05:00" }),
			now,
		)
		assert.include(first.key, ":logsTimeseries:")
		assert.strictEqual(first.ttlSeconds, 15)
		assert.notStrictEqual(first.key, second.key)
	})

	it("keys whole chart responses and list pages exactly, even inside a live snap interval", () => {
		for (const query of [
			logs,
			traces,
			{ kind: "list", source: "traces" },
			{
				kind: "sparklines",
				source: "metrics",
				metricType: "gauge",
				metricNames: [MetricName.make("cpu")],
				bucketSeconds: 5,
			},
		] as const) {
			const first = blobCacheOptions("org", "all", request(query), now)
			const shifted = blobCacheOptions(
				"org",
				"all",
				request(query, { ...window, endTime: "2026-01-01 01:00:00.001" }),
				now,
			)
			assert.notStrictEqual(first.key, shifted.key)
		}
	})

	it("uses the log-count policy with the current time and isolates readers", () => {
		const input = request(count)
		const live = blobCacheOptions("org", "all", input, now)
		assert.include(live.key, ":logsCount:")
		assert.strictEqual(live.ttlSeconds, 15)
		assert.strictEqual(blobCacheOptions("org", "all", input, now + 900_000).ttlSeconds, 900)
		assert.notStrictEqual(live.key, blobCacheOptions("org", "limited", input, now).key)
		assert.notStrictEqual(live.key, blobCacheOptions("other", "all", input, now).key)
	})

	it("keeps time-based TTLs for breakdowns and fixed TTLs for discovery", () => {
		const settled = now + 900_000
		const breakdown = request({
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "service",
		})
		const discovery = request({ kind: "promqlLabelValues", source: "metrics", label: "job" })
		assert.strictEqual(blobCacheOptions("org", "all", breakdown, settled).ttlSeconds, 900)
		assert.strictEqual(blobCacheOptions("org", "all", discovery, settled).ttlSeconds, 60)
	})
})
