import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Record as Rec, String as Str } from "effect"
import { compile, compileUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	metricsTimeseriesQuery,
	metricsTimeseriesRateQuery,
	metricsBreakdownQuery,
	metricsSparklinesQuery,
	listMetricsQuery,
	listMetricsWithTemporalityQuery,
	metricExemplarsQuery,
	metricTemporalityRawQuery,
} from "./metrics"
import { MetricExemplarsRequest, MetricName, OrgId } from "@maple/domain"
import { baselineWarehouseCapabilities } from "../../capabilities"
import { metricExemplars } from "../../registry/queries"
import { tryInlineNestedCteReads } from "../../runtime/raw-sql-ctes"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
	metricName: "cpu.utilization",
}

describe("metricsTimeseriesRateQuery", () => {
	it("reads no CTE from a nested level, which row-filtered warehouse tokens cannot resolve", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			groupBy: ["service"],
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(tryInlineNestedCteReads(sql)).toBe(sql)
	})
})

it("tells series of two instrumentation scopes apart", () => {
	const value = compileUnsafe(metricsTimeseriesQuery({ metricType: "sum" }), baseParams).sql
	expect(value).toMatch(/cityHash64\([^()]*ScopeName[^()]*ScopeVersion/)
	const rate = compileUnsafe(metricsTimeseriesRateQuery({ metricName: "requests" }), baseParams).sql
	expect(rate).toMatch(/PARTITION BY [^()]*ScopeName[^()]*ScopeVersion/)
	expect(rate).toMatch(/cityHash64\([^()]*ScopeName[^()]*ScopeVersion/)
})

// A point flagged NO_RECORDED_VALUE is stored with Value 0: read as a sample it is a false
// zero, and on a cumulative counter the next real sample reads as a reset.
describe("no-recorded-value points are skipped", () => {
	const STALE_SKIPPED = "bitAnd(Flags, 1) = 0"
	const occurrences = (sql: string) => Str.split(STALE_SKIPPED)(sql).length - 1

	it("reads value timeseries across metric types", () => {
		for (const metricType of ["sum", "gauge", "histogram", "exponential_histogram"] as const) {
			const { sql } = compileUnsafe(metricsTimeseriesQuery({ metricType }), baseParams)
			expect.soft(occurrences(sql), String(metricType)).toBe(1)
		}
	})

	it.each(["sum", "gauge"] as const)("%s rate timeseries", (metricType) => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({ metricType }), baseParams)
		expect(occurrences(sql)).toBe(1)
	})

	it("reads sparklines across metric types", () => {
		for (const metricType of ["sum", "gauge", "histogram"] as const) {
			const q = metricsSparklinesQuery({ metricType, metricNames: ["cpu.utilization"] })
			expect.soft(occurrences(compileUnsafe(q, baseParams).sql), String(metricType)).toBe(1)
		}
	})

	it("reads breakdowns across metric types", () => {
		for (const metricType of ["sum", "gauge", "histogram"] as const) {
			const { sql } = compileUnsafe(metricsBreakdownQuery({ metricType }), baseParams)
			expect.soft(occurrences(sql), String(metricType)).toBe(1)
		}
	})
})

describe("metricsBreakdownQuery", () => {
	it("applies negated and IN attribute filters on the datapoint labels", () => {
		const q = metricsBreakdownQuery({
			metricType: "gauge",
			groupByResourceAttributeKey: "host.name",
			attributeFilters: [
				{ key: "state", mode: "equals", value: "idle", negated: true },
				{ key: "cpu", mode: "in", values: ["cpu0", "cpu1"] },
			],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("NOT ((if(Attributes['state'] != '', Attributes['state'],")
		expect(sql).toContain("Attributes['cpu'] IN ('cpu0', 'cpu1')")
	})
})

it("a metric's temporalities", () => {
	{
		// merges the catalog mask per metric, and flags rows that name none
		const { sql } = compileUnsafe(listMetricsWithTemporalityQuery({ exactName: "jobs" }), baseParams)
		expect.soft(sql).toContain("groupBitOr(Temporalities) AS temporalities")
		expect.soft(sql).toContain("toUInt8(countIf(Temporalities = 0) > 0) AS temporalityUnknown")
		expect.soft(sql).toContain("toUnixTimestamp(minIf(Hour, Temporalities = 0)) AS unknownFromSec")
		expect.soft(sql).toContain("toUnixTimestamp(maxIf(Hour, Temporalities = 0)) AS unknownToSec")
		// Otherwise the same read as listMetricsQuery.
		expect
			.soft(Str.replace(/,\s+groupBitOr[\s\S]*?AS unknownToSec/, "")(sql))
			.toBe(compileUnsafe(listMetricsQuery({ exactName: "jobs" }), baseParams).sql)
	}
	{
		// reads one metric's raw points as the same mask
		const { sql } = compileUnsafe(
			metricTemporalityRawQuery({ metricType: "histogram", serviceName: "api" }),
			baseParams,
		)
		expect.soft(sql).toContain("FROM metrics_histogram")
		expect
			.soft(sql)
			.toContain(
				"groupBitOr(toUInt8(multiIf(AggregationTemporality = 1, 1, AggregationTemporality = 2, 2, 0)))",
			)
		expect.soft(sql).toContain("MetricName = 'cpu.utilization'")
		expect.soft(sql).toContain("ServiceName = 'api'")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		// No catalog answer to go by: the whole window.
		expect.soft(sql).not.toContain("fromUnixTimestamp(")
	}
})

// Rows reach callers through `decodeRows`; an underived row schema would leave
// `bucket` a string behind a `DateTime.Utc` type.
describe("metric rows decode buckets to DateTime.Utc", () => {
	const valueRow = {
		bucket: "2024-01-01 10:00:00.000000000",
		groupName: "api",
		value: 1,
		dataPointCount: "1",
		seriesCount: "1",
	}
	const rateRow = { ...valueRow, bucket: "2024-01-01 10:00:00" }
	const tenAm = Date.UTC(2024, 0, 1, 10)

	const bucketOf = <A extends { readonly bucket: DateTime.Utc }>(
		compiled: Effect.Effect<CompiledQuery<A>, unknown>,
		wire: Record<string, unknown>,
	) =>
		Effect.gen(function* () {
			const query = yield* compiled
			expect(query.rowSchemaSource).not.toBe("none")
			const [row] = yield* query.decodeRows([wire])
			assert.isDefined(row)
			return row.bucket
		})

	const cases = {
		"value timeseries": () =>
			bucketOf(compile(metricsTimeseriesQuery({ metricType: "gauge" }), baseParams), valueRow),
		"value timeseries, series-capped": () =>
			bucketOf(
				compile(
					metricsTimeseriesQuery({
						metricType: "gauge",
						groupByAttributeKey: "k",
						groupBy: ["attribute"],
						seriesLimit: 5,
					}),
					baseParams,
				),
				valueRow,
			),
		"rate timeseries": () =>
			bucketOf(compile(metricsTimeseriesRateQuery({ metricName: "requests" }), baseParams), rateRow),
		"rate timeseries from the span-metrics rollup": () =>
			bucketOf(
				compile(metricsTimeseriesRateQuery({ metricName: "calls", bucketSeconds: 3600 }), baseParams),
				rateRow,
			),
		sparklines: () =>
			bucketOf(compile(metricsSparklinesQuery({ metricType: "sum", metricNames: ["m"] }), baseParams), {
				bucket: "2024-01-01 10:00:00",
				metricName: "m",
				avgValue: 1,
				sumValue: 1,
				dataPointCount: "1",
			}),
	}

	for (const [name, bucket] of Rec.toEntries(cases)) {
		it.effect(name, () =>
			Effect.gen(function* () {
				expect(DateTime.toEpochMillis(yield* bucket())).toBe(tenAm)
			}),
		)
	}
})

describe("metricExemplars coarse sampling preserves requested bucket identity", () => {
	it.effect(
		"partitions exemplarRank by coarse sampleBucketSeconds while returning requested bucketSeconds",
		() =>
			Effect.gen(function* () {
				const orgId = OrgId.make("org_1")
				const capabilities = baselineWarehouseCapabilities()
				// 2 days at 60s = 2881 buckets > MAX_TIMESERIES_POINTS (1500) -> coarsens ranking up to
				// an integer multiple of 60s (120s) over `bucket`, keeping returned `bucket` on the 60s grid
				// without ever splitting a single requested bucket across two sample partitions.
				const compiled = yield* metricExemplars.compile(
					MetricExemplarsRequest.make({
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-03 00:00:00.000",
						bucketSeconds: 60,
						filters: {
							metricType: "histogram",
							metricName: MetricName.make("http.server.duration"),
						},
					}),
					orgId,
					capabilities,
				)
				expect(compiled.sql).toContain(
					"toStartOfInterval(metrics_histogram.TimeUnix, INTERVAL 60 SECOND)",
				)
				expect(compiled.sql).toContain("PARTITION BY toStartOfInterval(bucket, INTERVAL 120 SECOND)")
				// Under coverBuckets, ranking by the coarse sample interval keeps <= MAX_TIMESERIES_POINTS
				// partition winners so every region of the chart stays represented inside the hard LIMIT 1500.
				expect(compiled.sql).not.toContain("bucketRank")
				expect(compiled.sql).toContain("exemplarRank <= 3")
				expect(compiled.sql).toContain(
					"row_number() OVER (ORDER BY exemplarRank ASC, value DESC) AS coverRank",
				)
				expect(compiled.sql).toContain("exemplarRank = 1 OR coverRank <= 500")
				expect(compiled.sql).toContain("LIMIT 1500")
				// Direct callers passing a huge limit are still capped at MAX_TIMESERIES_POINTS.
				const capped = compileUnsafe(
					metricExemplarsQuery({
						metricType: "histogram",
						coverBuckets: true,
						limit: 50_000,
					}),
					{
						orgId: "org_1",
						metricName: "http.server.duration",
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-01 06:00:00.000",
						bucketSeconds: 60,
					},
				)
				expect(capped.sql).toContain("exemplarRank = 1 OR coverRank <= 1500")
				expect(capped.sql).toContain("LIMIT 1500")
				// When requested buckets already fit inside MAX_TIMESERIES_POINTS, no coarse partition is added.
				const fine = yield* metricExemplars.compile(
					MetricExemplarsRequest.make({
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-01 06:00:00.000",
						bucketSeconds: 60,
						filters: {
							metricType: "histogram",
							metricName: MetricName.make("http.server.duration"),
						},
					}),
					orgId,
					capabilities,
				)
				expect(fine.sql).toContain("PARTITION BY bucket ORDER BY value DESC")
				expect(fine.sql).not.toContain("toStartOfInterval(bucket, INTERVAL")
			}),
	)
})
