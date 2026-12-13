import { ceil, floor } from "@maple/math"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Effect, Schema } from "effect"
import { TestClock } from "effect/testing"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest, QuerySpec } from "@maple/domain/query-engine"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import {
	FIXTURE_START_TIME,
	FIXTURE_END_TIME,
	querySpecFixtures,
	type QuerySpecFixture,
} from "@maple/query-engine/benchmark"
import { BucketCacheService } from "@maple/query-engine/caching"
import { makeRecordingTracer, spansNamed } from "../../testing/recording-tracer"
import { makeWarehouseServiceStub, fakeCompiledQuery } from "../../testing/warehouse-test-support"
import { makeCachedExecute } from "./query-cached-execute"
import { makeTenant } from "./warehouse-query-test-support"

const fixtures: ReadonlyArray<QuerySpecFixture> = [
	...querySpecFixtures,
	{ label: "promql-label-values", query: { source: "metrics", kind: "promqlLabelValues", label: "job" } },
]

// Use complete buckets for the zero-read assertion. Partial edges intentionally
// require fresh reads and are exercised separately in QueryEngineCacheHitRate.
const requestFor = ({
	query,
	startTime = FIXTURE_START_TIME,
	endTime = FIXTURE_END_TIME,
}: QuerySpecFixture) => {
	if (query.kind === "timeseries" && query.bucketSeconds !== undefined) {
		const step = query.bucketSeconds * 1000
		const from = floor(parseWarehouseDateTime(startTime) / step) * step
		const to = ceil(parseWarehouseDateTime(endTime) / step) * step
		return new QueryEngineExecuteRequest({
			query,
			startTime: formatWarehouseDateTime(from),
			endTime: formatWarehouseDateTime(to),
		})
	}
	return new QueryEngineExecuteRequest({ query, startTime, endTime })
}

const json = Schema.fromJsonString(Schema.Unknown)
const encode = Schema.encodeSync(json)
const decode = Schema.decodeSync(json)

const harness = Effect.gen(function* () {
	const memory = makeMemoryBackend()
	const edge = makeEdgeCacheService({
		...memory,
		put: (bucket, key, value, ttl, now) => memory.put(bucket, key, decode(encode(value)), ttl, now),
	})
	const cache = yield* BucketCacheService.make.pipe(Effect.provideService(EdgeCacheService, edge))
	let reads = 0
	const read = Effect.sync(() => {
		reads++
	})
	const compiledQuery = fakeCompiledQuery((_, query) =>
		read.pipe(Effect.andThen(query.decodeRows([])), Effect.orDie),
	)
	const warehouse = makeWarehouseServiceStub({
		compiledQuery,
		compiledQueryWithCapabilities: (reader, compile, options) => compiledQuery(reader, compile, options),
	})
	const execute = makeCachedExecute(
		warehouse,
		{ labelValues: () => read.pipe(Effect.as({ warnings: [], data: ["api"] })) },
		edge,
		cache,
	)
	return { execute, reads: () => reads }
}).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))

const tenant = makeTenant()
const otherTenant = { ...tenant, orgId: OrgId.make("org_other") }

describe("query cache catalog", () => {
	it("covers every executable source and kind", () => {
		const declared = new Set<string>()
		for (const { fields } of QuerySpec.members) {
			const sources = "literals" in fields.source ? fields.source.literals : [fields.source.literal]
			for (const source of sources) declared.add(`${source}:${fields.kind.literal}`)
		}
		// Log lists go through the list_logs pipe, never the execute endpoint.
		declared.delete("logs:list")
		assert.deepStrictEqual(
			new Set(Arr.map(fixtures, ({ query }) => `${query.source}:${query.kind}`)),
			declared,
		)
	})

	for (const fixture of fixtures) {
		it.effect(`round-trips ${fixture.label} without a second read and isolates tenants`, () =>
			Effect.gen(function* () {
				yield* TestClock.setTime(Date.UTC(2026, 1, 1))
				const { execute, reads } = yield* harness
				const request = requestFor(fixture)
				const cold = yield* execute(tenant, request)
				const initial = reads()
				assert.isAbove(initial, 0)
				assert.deepStrictEqual(yield* execute(tenant, request), cold)
				assert.strictEqual(reads(), initial)
				yield* execute(otherTenant, request)
				assert.strictEqual(reads(), 2 * initial)
			}),
		)
	}

	it.effect("distinguishes high coverage from a request that avoided the warehouse", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 1, 1))
			const { execute, reads } = yield* harness
			const { spans, tracer } = makeRecordingTracer()
			const run = (endTime: string) =>
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						query: { source: "logs", kind: "timeseries", metric: "count", bucketSeconds: 60 },
						startTime: "2026-01-01 00:00:00",
						endTime,
					}),
				).pipe(Effect.withTracer(tracer))
			yield* run("2026-01-01 00:59:00")
			yield* run("2026-01-01 01:00:00")
			yield* run("2026-01-01 01:00:00")
			assert.strictEqual(reads(), 2)
			assert.deepStrictEqual(
				Arr.map(spansNamed(spans, "QueryEngineService.bucketCachedExecute"), ({ attributes }) => [
					attributes.get("cache.hit"),
					attributes.get("cache.bucketsReused"),
					attributes.get("cache.warehouse_query_count"),
				]),
				[
					[false, 0, 1],
					[false, 59, 1],
					[true, 60, 0],
				],
			)
		}),
	)
})
