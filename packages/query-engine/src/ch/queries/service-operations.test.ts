import { describe, expect, it } from "vitest"
import { DateTime, Option, Schema } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"

import {
	serviceOperationsSummaryQuery,
	serviceOperationsSummaryRowSchema,
	serviceOperationsTimeseriesQuery,
	serviceOperationsTimeseriesRowSchema,
} from "./service-operations"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("serviceOperationsSummaryQuery", () => {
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
})

it("reads the hourly tier only when a bucket spans whole hours", () => {
	const sqlOf = (bucketSeconds: number) =>
		compileUnsafe(
			serviceOperationsTimeseriesQuery({
				serviceName: "api",
				spanNames: ["GET /users"],
				bucketSeconds,
			}),
			{ ...baseParams, bucketSeconds },
		).sql
	expect(sqlOf(7200)).toContain("FROM service_operations_hourly")
	expect(sqlOf(5400)).not.toContain("FROM service_operations_hourly")
})

describe("hybrid minute coverage", () => {
	const minute = (value: string) => Math.floor(Date.parse(value) / 60_000) * 60_000

	it("assigns every requested timestamp to exactly one branch", () => {
		{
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
				expect.soft(Number(rawEdge) + Number(rollupInterior)).toBe(1)
			}
		}
		{
			// keeps every timestamp raw for a sub-minute window
			const start = Date.parse("2024-01-01T00:00:10Z")
			const end = Date.parse("2024-01-01T00:00:40Z")
			const firstFullMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(start))) + 60_000
			const endMinute = minute(DateTime.formatIso(DateTime.makeUnsafe(end)))
			for (const timestamp of [start, Date.parse("2024-01-01T00:00:25Z"), end]) {
				expect.soft(timestamp < firstFullMinute || timestamp >= endMinute).toBe(true)
				expect
					.soft(
						minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) >= firstFullMinute &&
							minute(DateTime.formatIso(DateTime.makeUnsafe(timestamp))) < endMinute,
					)
					.toBe(false)
			}
		}
	})
})

it("row schemas (BYO-CH UInt64-as-string)", () => {
	{
		// decodes numeric strings in summary rows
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
		expect.soft(decoded.spanCount).toBe(1200)
		expect.soft(decoded.errorRate).toBeCloseTo(0.0025)
		expect.soft(decoded.p95DurationMs).toBe(42)
		expect.soft(decoded.p99DurationMs).toBe(77)
	}
	{
		// reads a null average or percentile as 0, one column at a time
		const row = {
			spanName: "GET /users",
			spanCount: 1,
			estimatedSpanCount: 1,
			errorCount: 0,
			estimatedErrorCount: 0,
			errorRate: 0,
			avgDurationMs: 1,
			p50DurationMs: 1,
			p95DurationMs: 1,
			p99DurationMs: 1,
		}
		const decode = Schema.decodeUnknownOption(serviceOperationsSummaryRowSchema)
		for (const column of ["avgDurationMs", "p50DurationMs", "p95DurationMs", "p99DurationMs"]) {
			expect
				.soft(decode({ ...row, [column]: null }), column)
				.toEqual(Option.some({ ...row, [column]: 0 }))
		}
	}
	{
		// decodes numeric strings in timeseries rows
		const decoded = Schema.decodeSync(serviceOperationsTimeseriesRowSchema)({
			bucket: "2024-01-01 00:00:00",
			spanName: "GET /users",
			count: "17",
		})
		expect.soft(decoded.count).toBe(17)
	}
})
