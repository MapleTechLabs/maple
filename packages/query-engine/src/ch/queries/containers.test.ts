import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Array as Arr, String as Str } from "effect"
import { compile, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	listContainersQuery,
	listContainersSummaryQuery,
	containerDetailSummaryQuery,
	containerCountersSummaryQuery,
	containerCounterRateTimeseriesQuery,
	containerFacetsQuery,
} from "./containers"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 60,
}

it("listContainersQuery", () => {
	// Scopes filter on aggregates, which a WHERE over raw rows cannot express.
	{
		// filters the saturated scope outside the grouping
		const { sql } = compileUnsafe(listContainersQuery({ scope: "saturated" }), baseParams)
		expect.soft(sql).toContain("GROUP BY containerName, hostName) AS containers")
		expect.soft(sql).toContain("WHERE containers.saturation >= 0.9")
	}
	{
		// scopes stale containers relative to the window end, not wall-clock now
		const { sql } = compileUnsafe(listContainersQuery({ scope: "stale" }), baseParams)
		expect.soft(sql).toContain("WHERE containers.lastSeen < '2024-01-02 00:00:00' - INTERVAL 300 SECOND")
		expect.soft(sql).not.toMatch(/__PARAM_\w+__/)
	}
	{
		// emits no scope predicate when none is asked for
		const { sql } = compileUnsafe(listContainersQuery({}), baseParams)
		expect.soft(sql).not.toContain("saturation >= 0.9")
	}
})

describe("listContainersSummaryQuery", () => {
	it("accepts the same filter set as the list", () => {
		const { sql } = compileUnsafe(
			listContainersSummaryQuery({ hostNames: ["host-1"], search: "api" }),
			baseParams,
		)
		expect(sql).toContain("'host-1'")
		expect(sql).toContain("'api'")
		expect(sql).toContain("OrgId = 'org_1'")
	})
})

describe("containerFacetsQuery", () => {
	it("scans only the single probe metric, not the full container metric set", () => {
		const { sql } = compileUnionUnsafe(containerFacetsQuery({}), baseParams)
		expect(sql).not.toContain("container.memory.percent")
		expect(sql).not.toContain("container.uptime")
	})
})

it("a container's uptime is its newest reading, not the longest one from before a restart", () => {
	const uptime =
		/ifNull\(ifNotFinite\(argMaxIf\([^()]*Value, [^()]*TimeUnix, [^()]*'container\.uptime'\), 0\), 0\) AS uptimeSeconds/
	expect(compileUnsafe(listContainersQuery({}), baseParams).sql).toMatch(uptime)
	expect(compileUnsafe(containerDetailSummaryQuery({ containerName: "c1" }), baseParams).sql).toMatch(
		uptime,
	)
})

describe("containerCountersSummaryQuery", () => {
	it("groups counters per host so cross-host counter offsets never fabricate a delta", () => {
		// `redis` on two hosts has two independent cumulative counters; a global
		// max-min would report their offset as restarts.
		const { sql } = compileUnsafe(containerCountersSummaryQuery({ containerName: "redis" }), baseParams)
		expect(sql).toContain("GROUP BY hostName")
		expect(sql).toContain("sum(hosts.restartsDelta) AS restartsDelta")
	})
})

describe("containerSumTimeseriesQuery", () => {
	it("groups block IO by the operation datapoint attribute and computes reset-aware rates", () => {
		const { sql } = compileUnsafe(
			containerCounterRateTimeseriesQuery({
				containerName: "redis",
				metricNames: ["container.blockio.io_service_bytes_recursive"],
				groupByAttributeKey: "operation",
			}),
			baseParams,
		)
		expect(sql).toContain("Attributes['operation']")
		expect(sql).toContain("lagInFrame")
		expect(sql).toContain("GROUP BY bucket, attributeValue")
		expect(sql).toContain("ifNull(ifNotFinite(sum(series_rates.rate), 0), 0) AS sumValue")
	})
})

// Same NaN hazard as the pod queries: a container with no limit emits no
// cpu.limit samples, so unguarded avgIf/maxIf would serialize null and fail
// the numeric decode for the whole page.
describe("conditional aggregates are NaN-guarded", () => {
	const queries: ReadonlyArray<[string, string]> = [
		["listContainersQuery", compileUnsafe(listContainersQuery({}), baseParams).sql],
		["listContainersSummaryQuery", compileUnsafe(listContainersSummaryQuery({}), baseParams).sql],
		[
			"containerDetailSummaryQuery",
			compileUnsafe(containerDetailSummaryQuery({ containerName: "c1" }), baseParams).sql,
		],
		[
			"containerCountersSummaryQuery",
			compileUnsafe(containerCountersSummaryQuery({ containerName: "c1" }), baseParams).sql,
		],
	]

	it("wraps every avgIf/maxIf in ifNotFinite", () => {
		for (const [name, sql] of queries) {
			const unguarded = Arr.fromIterable(Str.matchAll(/(?:^|[^(])\b(avgIf|maxIf)\(/g)(sql))
			expect(unguarded, `unguarded conditional aggregate in ${name}`).toEqual([])
			expect
				.soft(sql, `${name} wraps every avgIf/maxIf in ifNotFinite`)
				.toMatch(/ifNotFinite\((?:avgIf|maxIf)(?:OrNull)?\(/)
		}
	})
})

describe("container rows decode timestamps to DateTime.Utc", () => {
	it.effect("containerDetailSummaryQuery", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(containerDetailSummaryQuery({ containerName: "c" }), baseParams)
			expect(compiled.rowSchemaSource).toBe("derived")
			const [row] = yield* compiled.decodeRows([
				{
					containerName: "c",
					hostName: "h",
					containerId: "id",
					imageName: "img",
					composeProject: "",
					composeService: "",
					runtime: "docker",
					sourceId: "",
					firstSeen: "2024-01-01 09:00:00.000000000",
					lastSeen: "2024-01-01 10:00:00.500000000",
					cpuPct: 0.1,
					memoryPct: 0.2,
					cpuLimitCores: 1,
					uptimeSeconds: 60,
				},
			])
			assert.isDefined(row)
			expect(DateTime.formatIso(row.firstSeen)).toBe("2024-01-01T09:00:00.000Z")
			expect(DateTime.formatIso(row.lastSeen)).toBe("2024-01-01T10:00:00.500Z")
		}),
	)
})
