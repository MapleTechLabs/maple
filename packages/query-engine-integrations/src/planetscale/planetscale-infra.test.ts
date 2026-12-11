import { describe, expect, it } from "vitest"
import { DateTime, Effect } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { planetscaleBranchInfraTimeseriesSQL, planetscaleInfraTimeseriesSQL } from "./planetscale-infra"
import { OrgId } from "@maple/domain"

describe("planetscaleInfraTimeseriesSQL", () => {
	it("aligns branches per (branch, bucket) before summing them", () => {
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
		// Three levels: raw points -> per (branch, bucket) -> per bucket. Branches do
		// not sample at the same instants, so raw timestamps must never be summed
		// across branches directly.
		expect(sql).toContain("GROUP BY t, branch")
		expect(sql).toContain("toStartOfInterval")
		expect(sql).toContain("GROUP BY branch, bucket")
		expect(sql).toContain("GROUP BY bucket")
		expect(sql).toContain("sum(branchBuckets.connectionsAvg)")
		expect(sql).toContain("sum(branchBuckets.queriesAvg)")
		expect(sql).toContain("max(branchBuckets.cpuMax)")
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
						queriesSamples: "12",
						queries: "420.5",
						queryErrors: "0",
						queryErrorsSamples: "12",
						rowsReadSamples: "12",
						rowsWrittenSamples: "12",
						rowsRead: "18000",
						rowsWritten: "900",
						latencyP50Samples: "12",
						latencyP95Samples: "12",
						latencyP99Samples: "0",
						latencyP50Ms: "1.2",
						latencyP95Ms: "6.5",
						latencyP99Ms: "18",
						iopsSamples: "6",
						iops: "310",
						rssSamples: "6",
						cacheSamples: "6",
						memRssBytes: "1400000000",
						memCacheBytes: "2100000000",
						clusterSamples: "6",
						clusterCpuSamples: "6",
						clusterRamSamples: "6",
						clusterCpuCores: "0.5",
						clusterRamBytes: "4000000000",
						clusterName: "PS-40",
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
				queriesSamples: 12,
				queries: 420.5,
				queryErrors: 0,
				queryErrorsSamples: 12,
				rowsReadSamples: 12,
				rowsWrittenSamples: 12,
				rowsRead: 18000,
				rowsWritten: 900,
				latencyP50Samples: 12,
				latencyP95Samples: 12,
				latencyP99Samples: 0,
				latencyP50Ms: 1.2,
				latencyP95Ms: 6.5,
				latencyP99Ms: 18,
				iopsSamples: 6,
				iops: 310,
				rssSamples: 6,
				cacheSamples: 6,
				memRssBytes: 1400000000,
				memCacheBytes: 2100000000,
				clusterSamples: 6,
				clusterCpuSamples: 6,
				clusterRamSamples: 6,
				clusterCpuCores: 0.5,
				clusterRamBytes: 4000000000,
				clusterName: "PS-40",
			},
		])
	})

	it("gates each metric by its own sample count, never a sibling's", () => {
		const { sql } = compileUnsafe(planetscaleInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
		})
		// A timestamp with queries but no latency must not average latency as 0 ms:
		// each metric averages only over timestamps whose own count is positive.
		expect(sql).toContain("avgIf(points.queriesAt, points.queriesN > 0)")
		// Errors, writes and each percentile carry their own count: an errors-only or
		// p50-only timestamp is a gap for its siblings, never a measured zero.
		expect(sql).toContain("avgIf(points.queryErrorsAt, points.queryErrorsN > 0)")
		expect(sql).toContain("avgIf(points.rowsWrittenAt, points.rowsWrittenN > 0)")
		expect(sql).toContain("sum(branchBuckets.latencyP99Pts) AS latencyP99Samples")
		expect(sql).toContain("max(branchBuckets.latencyP99)")
		// A WAL-only timestamp must not average in as zero connections.
		expect(sql).toContain("avgIf(points.totalConnections, points.connectionsN > 0)")
		expect(sql).toContain("avgIf(points.iopsAt, points.iopsN > 0)")
		// An outer alias equal to an inner column makes ClickHouse nest aggregates (code 184).
		expect(sql).toContain("sum(branchBuckets.walPts) AS walSamples")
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
		expect(sql).toContain("availableN > 0")
		// Capacity and used bytes come from the same branch-bucket average, so the
		// rail can never pair a capacity from one moment with a used from another.
		expect(sql).toContain(
			"avgIf(points.capacityTotal, (points.availableN > 0 AND points.capacityTotal > 0))",
		)
		expect(sql).toContain("sum(branchBuckets.usedAvg)")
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
