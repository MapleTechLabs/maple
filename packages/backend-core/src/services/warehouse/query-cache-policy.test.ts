import { assert, it } from "@effect/vitest"

import { MetricName } from "@maple/domain"
import { QueryEngineExecuteRequest, type QuerySpec } from "@maple/domain/query-engine"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { blobCacheOptions as options, selectQueryCachePath as select } from "./query-cache-policy"

const window = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 01:00:00" }
const now = Date.UTC(2026, 0, 1, 1)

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

it("registry cache identity", () => {
	// uses the registry fallback TTL and the full window when a series needs a blob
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

	// uses the log-count policy with the current time and isolates readers
	const input = request(count)
	const live = blobCacheOptions("org", "all", input, now)
	assert.include(live.key, ":logsCount:")
	assert.strictEqual(live.ttlSeconds, 15)
	assert.strictEqual(blobCacheOptions("org", "all", input, now + 900_000).ttlSeconds, 900)
	assert.notStrictEqual(live.key, blobCacheOptions("org", "limited", input, now).key)
	assert.notStrictEqual(live.key, blobCacheOptions("other", "all", input, now).key)
})

it("caches charts that read a series' previous sample whole", () => {
	const metrics = (
		metric: "rate" | "increase" | "avg" | "p95",
		metricType: "sum" | "gauge" | "histogram",
	) =>
		selectQueryCachePath(
			request({
				kind: "timeseries",
				source: "metrics",
				metric,
				filters: { metricName: MetricName.make("requests"), metricType },
			}),
			true,
		)
	assert.deepInclude(metrics("increase", "sum"), { kind: "blob", reason: "previous_sample" })
	assert.deepInclude(metrics("rate", "gauge"), { kind: "blob", reason: "previous_sample" })
	assert.deepInclude(metrics("p95", "histogram"), { kind: "blob", reason: "previous_sample" })
	assert.strictEqual(metrics("avg", "gauge").kind, "bucket")
})
