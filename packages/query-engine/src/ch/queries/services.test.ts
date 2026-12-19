import { describe, expect, it } from "vitest"
import { Array as Arr, String as Str } from "effect"
import { compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	serviceOverviewQuery,
	serviceCatalogQuery,
	serviceHealthSnapshotQuery,
	serviceHealthBaselineQuery,
	serviceEnvironmentsQuery,
	serviceUsageQuery,
	servicesFacetsQuery,
} from "./services"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("serviceCatalogQuery", () => {
	it("aggregates by service name with pruning filters and limit-plus-one pagination", () => {
		const { sql } = compileUnsafe(
			serviceCatalogQuery({
				deploymentEnvironment: "production",
				serviceNamespace: "checkout",
				limit: 21,
				offset: 20,
			}),
			baseParams,
		)
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Hour >= if(toDateTime('2024-01-01 00:00:00')")
		expect(sql).toContain("GROUP BY serviceName")
		expect(sql).toContain("LIMIT 21")
		expect(sql).toContain("OFFSET 20")
	})
})

describe("serviceHealthSnapshotQuery", () => {
	it("reads the hourly aggregate and merges weighted golden signals", () => {
		const { sql } = compileUnsafe(
			serviceHealthSnapshotQuery({ environments: ["production"] }),
			baseParams,
		)

		expect(sql).toContain("sum(WeightedCount) AS requestCount")
		expect(sql).toContain("sum(WeightedErrorCount) AS errorCount")
		expect(sql).toContain("quantilesTDigestWeightedMerge(0.95)(DurationQuantiles)")
		expect(sql).toContain("GROUP BY serviceName, environment")
		expect(sql).not.toContain("service_overview_spans")
	})
})

describe("serviceOverviewQuery exclusions", () => {
	it("emits NOT IN for every excluded dimension", () => {
		const { sql } = compileUnsafe(
			serviceOverviewQuery({
				excludedEnvironments: ["staging"],
				excludedNamespaces: ["internal"],
				excludedCommitShas: ["deadbeef"],
			}),
			baseParams,
		)
		expect(sql).toContain("DeploymentEnv NOT IN ('staging')")
		expect(sql).toContain("ServiceNamespace NOT IN ('internal')")
		expect(sql).toContain("CommitSha NOT IN ('deadbeef')")
	})
})

it("serviceOverviewQuery", () => {
	{
		// splices raw and hourly tiers and collapses per-commit rows to one row per service
		const q = serviceOverviewQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("FROM service_overview_spans")
		expect.soft(sql).toContain("FROM service_overview_hourly")

		// Inner level keeps the commit dimension so the breakdown survives...
		expect.soft(sql).toContain("GROUP BY cServiceName, cServiceNamespace, cEnvironment, cCommitSha")
		// ...carrying the quantiles as an unfinalized state. A finalized quantile
		// here could only be averaged by the outer level, which is the bug this
		// query exists to fix.
		expect.soft(sql).toContain("quantilesTDigestMergeState(0.5, 0.95, 0.99)(bDurationQuantiles)")

		// Outer level collapses to the grain the UI renders.
		expect.soft(sql).toContain("GROUP BY serviceName, environment")
		expect.soft(sql).toContain("quantilesTDigestMerge(0.5, 0.95, 0.99)(cDurationQuantiles)")
		expect.soft(sql).toContain("argMax(cServiceNamespace, cEstimatedSpanCount)")
		expect.soft(sql).toContain("sum(service_commit_rows.cSpanCount) AS throughput")
		expect.soft(sql).toContain("sum(service_commit_rows.cErrorCount) AS errorCount")
		expect.soft(sql).toContain("sum(service_commit_rows.cEstimatedErrorCount) AS estimatedErrorCount")
		expect.soft(sql).toContain("min(service_commit_rows.cFirstSeen) AS firstSeen")

		// Commits ride along as a capped, count-descending tuple array rather than
		// one row per commit. `arrayReverseSort`, not `arraySort(x -> -x.2)`: the
		// counts are UInt64 and negating an unsigned integer wraps.
		expect
			.soft(sql)
			.toMatch(/arrayReverseSort\(x -> x\.2, groupArray\(tuple\([\s\S]*\), 1, 20\) AS commits/)
		expect.soft(sql).not.toContain("AS commitSha")

		expect.soft(sql).toContain("ORDER BY throughput DESC")
		// On the collapsed grain, so a few frequently-deployed services can no
		// longer consume the budget and silently drop other services off the list.
		expect.soft(sql).toContain("LIMIT 500")
	}
	{
		// merges sampling-corrected counts from raw edges and hourly interiors
		const q = serviceOverviewQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("sum(service_overview_spans.SampleRate)")
		expect
			.soft(sql)
			.toContain(
				"sumIf(service_overview_spans.SampleRate, service_overview_spans.StatusCode = 'Error')",
			)
		expect.soft(sql).toContain("sum(service_overview_hourly.EstimatedSpanCount)")
		expect.soft(sql).toContain("sum(service_windows.bEstimatedSpanCount)")
		// The old `anyIf(threshold)` approach must be gone — it was the bug.
		expect.soft(sql).not.toContain("dominantThreshold")
		expect.soft(sql).not.toContain("anyIf")
	}
})

describe("serviceHealthBaselineQuery", () => {
	it("compiles a per-service p95 baseline scoped to the org", () => {
		const q = serviceHealthBaselineQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain(
			"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 2) / 1000000 AS baselineP95LatencyMs",
		)
		expect(sql).toContain("sum(service_windows.bSpanCount) AS baselineSpanCount")
		// Baseline must NOT split by commit — health compares service+env totals.
		expect(sql).toContain("GROUP BY serviceName, serviceNamespace, environment")
		expect(sql).not.toContain("commitSha")
		expect(sql).toContain("LIMIT 200")
	})
})

describe("serviceEnvironmentsQuery", () => {
	it("compiles a service-scoped, time-windowed distinct-environments query", () => {
		const q = serviceEnvironmentsQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		// Scoped to the active window so date partitions are pruned.
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Timestamp <= '2024-01-02 00:00:00'")
		expect(sql).toContain("GROUP BY environment")
	})
})

describe("serviceUsageQuery", () => {
	it("snaps both Hour bounds to hour boundaries so sub-hour ranges still match", () => {
		// `service_usage` is hourly-keyed; without snapping, a "last 15 min" query
		// like 22:23–22:38 returns no rows. The fix wraps both bounds with
		// `toStartOfHour(toDateTime(...))` so the enclosing hour contributes.
		const q = serviceUsageQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Hour >= toStartOfHour(toDateTime('2024-01-01 00:00:00'))")
		expect(sql).toContain("Hour <= toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
	})
})

describe("servicesFacetsQuery", () => {
	it("emits a non-empty-filtered branch per facet type the UI keys on", () => {
		const q = servicesFacetsQuery()
		const { sql } = compileUnionUnsafe(q, baseParams)
		const facetTypes = Arr.map(Arr.fromIterable(Str.matchAll(/'(\w+)' AS facetType/g)(sql)), (m) => m[1])
		expect(facetTypes).toEqual(
			expect.arrayContaining(["environment", "namespace", "commit_sha", "service"]),
		)
		expect(sql).toContain("bEnvironment != ''")
		expect(sql).toContain("bServiceNamespace != ''")
		expect(sql).toContain("bCommitSha != ''")
		expect(sql).toContain("bServiceName != ''")
		expect(sql).toContain("FROM service_overview_spans")
		expect(sql).toContain("FROM service_overview_hourly")
	})
})
