import { describe, expect, it } from "vitest"
import { DateTime, Effect } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { planetscaleBranchInfraTimeseriesSQL, planetscaleInfraTimeseriesSQL } from "./planetscale-infra"
import { OrgId } from "@maple/domain"

describe("planetscaleInfraTimeseriesSQL", () => {
	it("buckets per-timestamp totals for one database", () => {
		const { sql } = compileUnsafe(planetscaleInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
		})
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'main-db'",
		)
		// Inner per-timestamp grouping, outer bucketed aggregation.
		expect(sql).toContain("GROUP BY t")
		expect(sql).toContain("toStartOfInterval")
		expect(sql).toContain("GROUP BY bucket")
		expect(sql).toContain("avg(points.totalConnections)")
		expect(sql).toContain("max(points.cpuMax)")
		expect(sql).toContain("ORDER BY bucket ASC")
	})

	it("decodes ClickHouse numeric strings through the row schema", () => {
		const compiled = compileUnsafe(planetscaleInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
		})
		expect(
			Effect.runSync(
				compiled.decodeRows([
					{
						bucket: "2026-07-02 00:00:00.000",
						connectionsAvg: "12.5",
						cpuMaxPercent: "80",
						memMaxPercent: "70.25",
						replicaLagMaxSeconds: "2",
						// Numerics arrive quoted on BYO-ClickHouse.
						storageUsedPercent: "66.9",
						storageSamples: "288",
						storageCapacityBytes: "100000595968",
						storageUsedBytes: "16140005376",
						walBytes: "2281701376",
						walSamples: "34",
						queries: "420.5",
						queryErrors: "0",
						rowsRead: "18000",
						rowsWritten: "900",
						latencyP50Ms: "1.2",
						latencyP95Ms: "6.5",
						latencyP99Ms: "18",
						workloadSamples: "60",
						iops: "310",
						memRssBytes: "1400000000",
						memCacheBytes: "2100000000",
						podSamples: "30",
					},
				]),
			),
		).toEqual([
			{
				bucket: DateTime.makeUnsafe("2026-07-02T00:00:00Z"),
				connectionsAvg: 12.5,
				cpuMaxPercent: 80,
				memMaxPercent: 70.25,
				replicaLagMaxSeconds: 2,
				storageUsedPercent: 66.9,
				storageSamples: 288,
				storageCapacityBytes: 100000595968,
				storageUsedBytes: 16140005376,
				walBytes: 2281701376,
				walSamples: 34,
				queries: 420.5,
				queryErrors: 0,
				rowsRead: 18000,
				rowsWritten: 900,
				latencyP50Ms: 1.2,
				latencyP95Ms: 6.5,
				latencyP99Ms: 18,
				workloadSamples: 60,
				iops: 310,
				memRssBytes: 1400000000,
				memCacheBytes: 2100000000,
				podSamples: 30,
			},
		])
	})

	it("keeps every series' sample count apart from the aggregate it guards", () => {
		const { sql } = compileUnsafe(planetscaleInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
		})
		// An outer alias equal to an inner column makes ClickHouse nest aggregates (code 184).
		expect(sql).toContain("avgIf(points.queriesAt, points.workloadSamplesAt > 0)")
		expect(sql).toContain("sum(points.walSamplesAt) AS walSamples")
		expect(sql).toContain("planetscale_api_latency_p99_ms")
	})

	it("aggregates volume gauges without counting unsampled buckets as full", () => {
		const { sql } = compileUnsafe(planetscaleInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
		})
		expect(sql).toContain("planetscale_volume_capacity_bytes")
		expect(sql).toContain("planetscale_volume_available_bytes")
		// Free space is scraped less often than capacity; buckets with no free-space
		// sample must be excluded rather than read as zero bytes free.
		expect(sql).toContain("availableSamples > 0")
		// Phrased so SQL precedence yields a percentage, see planetscale-storage.test.ts.
		expect(sql).toContain("100 - (points.availableBytes / points.capacityBytes * 100)")
	})
})

describe("planetscaleBranchInfraTimeseriesSQL", () => {
	it("scopes the same rollup to a single branch", () => {
		const { sql } = compileUnsafe(planetscaleBranchInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
			branch: "pr-246",
		})
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'main-db'",
		)
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) = 'pr-246'",
		)
		expect(sql).toContain("GROUP BY bucket")
		expect(sql).toContain("ORDER BY bucket ASC")
	})
})
