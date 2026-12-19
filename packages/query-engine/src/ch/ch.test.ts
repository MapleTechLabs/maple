import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { tracesTimeseriesQuery, tracesBreakdownQuery, tracesListQuery } from "./queries/traces"

import { tracesDurationStatsQuery, recentTraceTimeProbeQuery } from "./queries/errors"
import { OrgId } from "@maple/domain"
import { String as Str, Array as Arr } from "effect"

describe("tracesTimeseriesQuery", () => {
	const baseParams = {
		orgId: OrgId.make("org_123"),
		startTime: "2024-01-01 00:00:00",
		endTime: "2024-01-02 00:00:00",
		bucketSeconds: 3600,
	}

	it("emits sum(SampleRate) when needsSampling is true", () => {
		{
			const q = tracesTimeseriesQuery({ metric: "count", needsSampling: true })
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("sum(traces.SampleRate) AS estimatedSpanCount")
			// The old non-deterministic `anyIf(threshold)` is gone — it was the bug.
			expect.soft(sql).not.toContain("dominantThreshold")
			expect.soft(sql).not.toContain("anyIf")
		}
		{
			// routes eligible hourly trace timeseries to traces_aggregates_hourly
			const q = tracesTimeseriesQuery({
				metric: "p95_duration",
				needsSampling: false,
				rootOnly: true,
				groupBy: ["service"],
				bucketSeconds: 3600,
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("FROM traces_aggregates_hourly")
			// Whole-hour interior state is re-emitted for the union, then merged once
			// in the outer query alongside the raw partial-hour edges.
			expect
				.soft(sql)
				.toContain("quantilesTDigestWeightedMergeState(0.5, 0.95, 0.99)(DurationQuantiles)")
			expect
				.soft(sql)
				.toContain(
					"quantilesTDigestWeightedState(0.5, 0.95, 0.99)(Duration, toUInt32(greatest(SampleRate, 1.0)))",
				)
			expect.soft(sql).toContain("quantilesTDigestWeightedMerge(0.5, 0.95, 0.99)(bDurationQuantiles)")
			expect.soft(sql).toContain("IsEntryPoint = 1")
			expect.soft(sql).not.toContain("FROM service_overview_spans")
		}

		// This is the shape `computeAlertBuckets` produces: one metric, sub-hour
		// bucket, root spans only, and no `allMetrics`. It used to fall all the way
		// through to a flat scan of the per-span `service_overview_spans` because
		// `canUseAnnualServiceOverview` demanded `allMetrics === true` — 165k scans
		// per 3 days against a 325M-row table while the 2.2M-row minutely rollup
		// built for it sat unreachable.
		//
		// Asserting the minutely tier specifically, NOT just the presence of a table
		// name: the tiered union reads `service_overview_spans` too (as its partial-
		// bucket edge), so `toContain("FROM service_overview_spans")` passes on both
		// routes and cannot tell them apart. That weak assertion is what let the
		// regression sit here unnoticed.
		{
			// routes fine-grained single-metric trace timeseries to the minutely rollup
			const q = tracesTimeseriesQuery({
				metric: "p95_duration",
				needsSampling: false,
				rootOnly: true,
				bucketSeconds: 300,
			})
			const { sql } = compileUnsafe(q, { ...baseParams, bucketSeconds: 300 })
			expect.soft(sql).toContain("FROM service_overview_minutely")
			// The raw edge covers only the partial minutes at the window's ends.
			expect.soft(sql).toContain("FROM service_overview_spans")
			// Sub-hour buckets have no position inside an hour-floored row.
			expect.soft(sql).not.toContain("FROM service_overview_hourly")
			expect.soft(sql).not.toContain("FROM traces_aggregates_hourly")
		}
		{
			// keeps all-metrics and Apdex timeseries off traces_aggregates_hourly
			const allMetrics = compileUnsafe(
				tracesTimeseriesQuery({
					metric: "count",
					needsSampling: true,
					allMetrics: true,
					rootOnly: true,
					bucketSeconds: 3600,
				}),
				baseParams,
			).sql
			const apdex = compileUnsafe(
				tracesTimeseriesQuery({
					metric: "apdex",
					needsSampling: false,
					rootOnly: true,
					bucketSeconds: 3600,
				}),
				baseParams,
			).sql

			expect.soft(allMetrics).toContain("FROM service_overview_spans")
			expect.soft(allMetrics).not.toContain("FROM traces_aggregates_hourly")
			expect.soft(apdex).toContain("FROM service_overview_spans")
			expect.soft(apdex).not.toContain("FROM traces_aggregates_hourly")
		}
	})

	// Either spelling of the renamed deployment-environment resource attribute
	// has to match either stored key: our SDKs dual-emit, a current OTel SDK
	// sends only `deployment.environment.name`, an older one only the legacy key.
	it("matches both spellings of the deployment environment", () => {
		for (const key of ["deployment.environment", "deployment.environment.name"]) {
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				resourceAttributeFilters: [{ key, value: "production", mode: "equals" }],
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect
				.soft(sql, `matches both deployment-environment spellings when filtering on ${key}`)
				.toContain(
					"if(ResourceAttributes['deployment.environment.name'] != '', ResourceAttributes['deployment.environment.name'], ResourceAttributes['deployment.environment']) = 'production'",
				)
		}
	})

	it("falls back to raw traces when groupBy includes span_name", () => {
		{
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["span_name"],
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("FROM traces")
		}
		{
			// falls back to raw traces when resourceAttributeFilters are set
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				resourceAttributeFilters: [{ key: "host.name", value: "server-1", mode: "equals" }],
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("FROM traces")
			expect.soft(sql).toContain("ResourceAttributes['host.name'] = 'server-1'")
		}
		{
			// escapes special characters in filter values
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				serviceName: "it's-a-service",
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("ServiceName = 'it\\'s-a-service'")
		}
	})
})

describe("tracesBreakdownQuery", () => {
	const baseParams = {
		orgId: OrgId.make("org_123"),
		startTime: "2024-01-01 00:00:00",
		endTime: "2024-01-02 00:00:00",
	}

	it("keeps custom attribute breakdowns on raw traces", () => {
		const q = tracesBreakdownQuery({
			metric: "count",
			groupBy: "attribute",
			groupByAttributeKey: "rpc.service",
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM traces")
		expect(sql).not.toContain("FROM service_overview_spans")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the breakdown's group key
		expect(sql).toContain("SpanAttributes['rpc.service'] AS name")
	})
})

describe("tracesListQuery", () => {
	const baseParams = {
		orgId: OrgId.make("org_123"),
		startTime: "2024-01-01 00:00:00",
		endTime: "2024-01-02 00:00:00",
	}

	it("uses traces table when rootOnly (MV disabled)", () => {
		{
			const q = tracesListQuery({ rootOnly: true })
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).toContain("FROM traces")
		}
		{
			// wraps a negated contains attribute filter in NOT (positionCaseInsensitive ...)
			const q = tracesListQuery({
				attributeFilters: [{ key: "http.route", value: "/health", mode: "contains", negated: true }],
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect
				.soft(sql)
				.toContain("NOT (positionCaseInsensitive(SpanAttributes['http.route'], '/health') > 0)")
		}
	})
})

describe("converted queries", () => {
	const baseParams = { orgId: OrgId.make("org_1"), startTime: "2024-01-01", endTime: "2024-01-02" }

	it("tracesDurationStatsQuery compiles with positionCaseInsensitive", () => {
		{
			const q = tracesDurationStatsQuery({
				serviceName: "api",
				matchModes: { serviceName: "contains" },
			})
			const { sql } = compileUnsafe(q, baseParams)
			// On both tiers: the trace_list_mv edges and the hourly interior.
			expect
				.soft(
					Arr.fromIterable(
						Str.matchAll(/positionCaseInsensitive\((\w+\.)?ServiceName, 'api'\) > 0/g)(sql),
					),
				)
				.toHaveLength(2)
		}
		{
			// recentTraceTimeProbeQuery bounds the trace's MaxTimestamp below for partition pruning
			const q = recentTraceTimeProbeQuery({ traceId: "abc123" })
			const { sql } = compileUnsafe(q, { orgId: OrgId.make("org_1"), startTime: "2026-04-15 13:00:00" })
			expect.soft(sql).toContain("trace_index.MaxTimestamp >= '2026-04-15 13:00:00'")
			// Lower bound only — "recent" needs no upper bound.
			expect.soft(sql).not.toContain("Timestamp <=")
		}
	})
})
