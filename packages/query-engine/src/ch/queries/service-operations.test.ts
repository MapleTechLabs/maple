import { floor } from "@maple/math"
import { describe, expect, it } from "vitest"
import { DateTime, Schema, String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { NORMALIZED_SPAN_NAME_SQL } from "@maple/domain/tinybird/span-display-name"
import {
	serviceOperationsSummaryQuery,
	serviceOperationsSummaryRawQuery,
	serviceOperationsSummaryRowSchema,
	serviceOperationsTimeseriesQuery,
	serviceOperationsTimeseriesRawQuery,
	serviceOperationsTimeseriesRowSchema,
} from "./service-operations"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("serviceOperationsSummaryQuery", () => {
	it("retains the previous raw implementations as rollout rollback paths", () => {
		const summary = compileUnsafe(serviceOperationsSummaryRawQuery({ serviceName: "api" }), baseParams)
		const timeseries = compileUnsafe(
			serviceOperationsTimeseriesRawQuery({ serviceName: "api", spanNames: ["GET /users"] }),
			{ ...baseParams, bucketSeconds: 300 },
		)
		expect(summary.sql).toContain("FROM traces")
		expect(summary.sql).not.toContain("service_operations_minutely")
		expect(timeseries.sql).toContain("FROM traces")
		expect(timeseries.sql).not.toContain("service_operations_minutely")
	})

	it("combines raw edges, minutely boundary hours, and complete hourly interiors", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("FROM service_operations_minutely")
		expect(sql).toContain("FROM service_operations_hourly")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Minute >= if(toDateTime('2024-01-01 00:00:00')")
		expect(sql).toContain("Minute < toStartOfMinute(toDateTime('2024-01-02 00:00:00'))")
		expect(sql).toContain("Hour >= if(toDateTime('2024-01-01 00:00:00')")
		expect(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
		expect(sql).toContain("ORDER BY estimatedSpanCount DESC")
		expect(sql).toContain("LIMIT 25")
	})

	it("keys operations on the HTTP display span name", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		// httpDisplaySpanName rewrites "http.server GET" + route → "GET /api/users"
		expect(sql).toContain("http.route")
		expect(sql).toContain("url.path")
		// The builder qualifies source columns; the shared write-side fragment does not.
		const onTraces = Str.replace(
			/(?<![\w.])(SpanName|SpanAttributes)\b/g,
			"traces.$1",
		)(NORMALIZED_SPAN_NAME_SQL)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- raw edges must normalize names like the rollup write side, or rows never merge
		expect(sql).toContain(`${onTraces} AS bSpanName`)
	})

	it("merges exact, sampling-weighted, error, duration, and t-digest state", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("sum(traces.SampleRate) AS bEstimatedSpanCount")
		expect(sql).toContain("sumIf(traces.SampleRate, traces.StatusCode = 'Error') AS bEstimatedErrorCount")
		expect(sql).toContain("countIf(traces.StatusCode = 'Error') AS bErrorCount")
		// Three levels merged out of two-level stored state — see RAW_DURATION_STATE.
		expect(sql).toContain("quantilesTDigestState(0.5, 0.95, 0.99)(Duration)")
		expect(sql).toContain("quantilesTDigestMergeState(0.5, 0.95, 0.99)(DurationQuantiles)")
		expect(sql).toContain(
			"if(sum(operation_windows.bEstimatedSpanCount) > 0, sum(operation_windows.bEstimatedErrorCount) / sum(operation_windows.bEstimatedSpanCount), 0) AS errorRate",
		)
		expect(sql).toContain("quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 1")
		expect(sql).toContain("quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 2")
		expect(sql).toContain("quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 3")
	})

	it("applies environment filter via ResourceAttributes", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api", environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) IN ('production')",
		)
		expect(sql).toContain("DeploymentEnv IN ('production')")
	})

	it("preserves internal operations by applying no SpanKind filter", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("SpanKind IN")
	})

	it("respects a custom limit", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api", limit: 5 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 5")
	})

	it("uses disjoint raw and rollup boundaries for partial edge minutes", () => {
		const q = serviceOperationsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, {
			orgId: OrgId.make("org_1"),
			startTime: "2024-01-01 00:00:30",
			endTime: "2024-01-01 00:02:15",
		})
		expect(sql).toContain("Timestamp < if(toDateTime('2024-01-01 00:00:30') = toStartOfMinute")
		expect(sql).toContain("Timestamp >= toStartOfMinute(toDateTime('2024-01-01 00:02:15'))")
		expect(sql).toContain("Minute >= if(toDateTime('2024-01-01 00:00:30') = toStartOfMinute")
		expect(sql).toContain("Minute < toStartOfMinute(toDateTime('2024-01-01 00:02:15'))")
	})

	it("keeps sub-minute and empty windows valid", () => {
		for (const [startTime, endTime] of [
			["2024-01-01 00:00:10", "2024-01-01 00:00:40"],
			["2024-01-01 00:00:10", "2024-01-01 00:00:10"],
		] as const) {
			const { sql } = compileUnsafe(serviceOperationsSummaryQuery({ serviceName: "api" }), {
				orgId: OrgId.make("org_1"),
				startTime,
				endTime,
			})
			expect(sql).toContain(`Timestamp >= '${startTime}'`)
			expect(sql).toContain(`Timestamp <= '${endTime}'`)
		}
	})
})

describe("serviceOperationsTimeseriesQuery", () => {
	it("buckets sampling-weighted counts per operation", () => {
		const q = serviceOperationsTimeseriesQuery({ serviceName: "api", spanNames: ["GET /users"] })
		const { sql } = compileUnsafe(q, { ...baseParams, bucketSeconds: 300 })
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("FROM service_operations_minutely")
		expect(sql).toContain("toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND)")
		expect(sql).toContain("toStartOfInterval(service_operations_minutely.Minute, INTERVAL 300 SECOND)")
		expect(sql).toContain("sum(traces.SampleRate) AS count")
		expect(sql).toContain("sum(service_operations_minutely.EstimatedSpanCount) AS count")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("GROUP BY bucket, spanName")
		expect(sql).toContain("ORDER BY bucket ASC")
	})

	it("uses the annual hourly rollup for hour-sized buckets", () => {
		const q = serviceOperationsTimeseriesQuery({
			serviceName: "api",
			spanNames: ["GET /users"],
			bucketSeconds: 3600,
		})
		const { sql } = compileUnsafe(q, { ...baseParams, bucketSeconds: 3600 })
		expect(sql).toContain("FROM service_operations_hourly")
		expect(sql).toContain("FROM service_operations_minutely")
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("Hour >= if(toDateTime('2024-01-01 00:00:00')")
	})

	it("matches rollup rows directly on normalized SpanName", () => {
		const q = serviceOperationsTimeseriesQuery({ serviceName: "api", spanNames: ["GET /users"] })
		const { sql } = compileUnsafe(q, { ...baseParams, bucketSeconds: 300 })
		expect(sql).toContain("SpanName IN ('GET /users')")
		expect(sql).not.toContain("SpanName IN ('GET /users') OR")
		// The display-name rewrite remains only for the two raw edge fragments.
		expect(sql).toContain("http.route")
	})
})

describe("hybrid minute coverage", () => {
	const minute = (value: string) => floor(Date.parse(value) / 60_000) * 60_000

	it("assigns every requested timestamp to exactly one branch", () => {
		const start = Date.parse("2024-01-01T00:00:30Z")
		const end = Date.parse("2024-01-01T00:03:15Z")
		const firstFullMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(start))) + 60_000
		const endMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(end)))
		const timestamps = [
			start,
			Date.parse("2024-01-01T00:00:59Z"),
			Date.parse("2024-01-01T00:01:00Z"),
			Date.parse("2024-01-01T00:02:59Z"),
			Date.parse("2024-01-01T00:03:00Z"),
			end,
		]

		for (const timestamp of timestamps) {
			const rawEdge = timestamp < firstFullMinute || timestamp >= endMinute
			const rollupInterior =
				minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) >= firstFullMinute &&
				minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) < endMinute
			expect(Number(rawEdge) + Number(rollupInterior)).toBe(1)
		}
	})

	it("keeps every timestamp raw for a sub-minute window", () => {
		const start = Date.parse("2024-01-01T00:00:10Z")
		const end = Date.parse("2024-01-01T00:00:40Z")
		const firstFullMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(start))) + 60_000
		const endMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(end)))
		for (const timestamp of [start, Date.parse("2024-01-01T00:00:25Z"), end]) {
			expect(timestamp < firstFullMinute || timestamp >= endMinute).toBe(true)
			expect(
				minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) >= firstFullMinute &&
					minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) < endMinute,
			).toBe(false)
		}
	})
})

describe("row schemas (BYO-CH UInt64-as-string)", () => {
	it("decodes numeric strings in summary rows", () => {
		const decoded = Schema.decodeSync(serviceOperationsSummaryRowSchema)({
			spanName: "GET /users",
			spanCount: "1200",
			estimatedSpanCount: 1200,
			errorCount: "3",
			estimatedErrorCount: 3,
			errorRate: "0.0025",
			avgDurationMs: 12.5,
			p50DurationMs: "10",
			p95DurationMs: "42",
			p99DurationMs: "77",
		})
		expect(decoded.spanCount).toBe(1200)
		expect(decoded.errorRate).toBeCloseTo(0.0025)
		expect(decoded.p95DurationMs).toBe(42)
		expect(decoded.p99DurationMs).toBe(77)
	})

	it("decodes numeric strings in timeseries rows", () => {
		const decoded = Schema.decodeSync(serviceOperationsTimeseriesRowSchema)({
			bucket: "2024-01-01 00:00:00",
			spanName: "GET /users",
			count: "17",
		})
		expect(decoded.count).toBe(17)
	})
})
