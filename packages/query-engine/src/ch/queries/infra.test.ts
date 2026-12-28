import { describe, expect, it } from "@effect/vitest"
import { Effect, Record as Rec, Array as Arr, String as Str } from "effect"
import { compile, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	listHostsQuery,
	hostDetailSummaryQuery,
	hostGaugeTimeseriesQuery,
	hostFilesystemTimeseriesQuery,
	hostFilesystemsQuery,
	hostFilesystemTotalsQuery,
	hostNetworkTimeseriesQuery,
	listPodsQuery,
	listPodsSummaryQuery,
	podDetailSummaryQuery,
	podRestartsQuery,
	podGaugeTimeseriesQuery,
	podFacetsQuery,
	listNodesQuery,
	nodeDetailSummaryQuery,
	nodeGaugeTimeseriesQuery,
	nodeFacetsQuery,
	listWorkloadsQuery,
	workloadDetailSummaryQuery,
	workloadGaugeTimeseriesQuery,
	workloadFacetsQuery,
	infraPresenceQuery,
} from "./infra"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 60,
}

it("listHostsQuery", () => {
	{
		// scopes to the org with every param bound
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		expect.soft(sql).toContain("FROM metrics_gauge")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).not.toMatch(/__PARAM_\w+__/)
	}
	{
		// scopes every branch to the org and the host search
		const { sql } = compileUnsafe(listHostsQuery({ search: "web" }), baseParams)
		const branches = Arr.fromIterable(
			Str.matchAll(/\bFROM (metrics_sum|metrics_gauge|infra_metrics_hourly)\b/g)(sql),
		)
		expect.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(branches.length)
		// The hosts page reads the search in its raw and rollup branches, and again wherever disk reads it.
		expect
			.soft(sql)
			.toContain("positionCaseInsensitive(metrics_gauge.ResourceAttributes['host.name'], 'web') > 0")
		expect
			.soft(sql)
			.toContain("positionCaseInsensitive(infra_metrics_hourly.Resource['host.name'], 'web') > 0")
	}
})

describe("hostFilesystemTotalsQuery", () => {
	// The chart's per-mount size: one value per state per scrape (a scrape stored twice reads once),
	// a scrape with both states, and only a size that held still.
	it("gives a mount's used + free only while it held still", () => {
		const { sql } = compileUnsafe(hostFilesystemTotalsQuery({ hostName: "h1" }), baseParams)
		expect(sql).toContain("max(metrics_sum.Value) AS bytes")
		expect(sql).toContain("GROUP BY hostName, mountpoint, device, state, sampleTime")
		expect(sql).toContain("metrics_sum.ResourceAttributes['host.name'] = 'h1'")
		expect(sql).toContain(
			"if(ifNotFinite(maxIf(scrapes.totalBytes, scrapes.stateCount = 2), 0) = ifNotFinite(minIf(scrapes.totalBytes, scrapes.stateCount = 2), 0), ifNotFinite(maxIf(scrapes.totalBytes, scrapes.stateCount = 2), 0), 0) AS totalBytes",
		)
	})
})

describe("hostDetailSummaryQuery", () => {
	// One host's page reads one host: the host row, both disk branches and both absolute-figure branches.
	it("scopes every branch, the absolute figures included, to the host", () => {
		const { sql } = compileUnsafe(hostDetailSummaryQuery({ hostName: "h1" }), baseParams)
		// The host row, both disk metrics and the absolute figures (both tables), raw and rollup each, and
		// the counted cores (both tables, raw only).
		expect(
			Arr.fromIterable(Str.matchAll(/(ResourceAttributes|Resource)\['host\.name'\] = 'h1'/g)(sql)),
		).toHaveLength(11)
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(
				`${table}.MetricName IN ('system.cpu.logical.count', 'system.memory.usage', 'system.memory.utilization')`,
			)
		}
	})
})

describe("host filesystem queries", () => {
	const compiledSql = {
		hostFilesystemsQuery: compileUnsafe(hostFilesystemsQuery({ hostName: "h" }), baseParams).sql,
		hostFilesystemTimeseriesQuery: compileUnsafe(
			hostFilesystemTimeseriesQuery({ hostName: "h" }),
			baseParams,
		).sql,
	}

	it("scopes both metric branches to the org and the host", () => {
		for (const [name, sql] of Rec.toEntries(compiledSql)) {
			expect
				.soft(
					Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql)),
					`${name} scopes both metric branches to the org and the host`,
				)
				.toHaveLength(2)
			expect
				.soft(
					Arr.fromIterable(Str.matchAll(/ResourceAttributes\['host\.name'\] = 'h'/g)(sql)),
					`${name} scopes both metric branches to the org and the host`,
				)
				.toHaveLength(2)
		}
	})
})

describe("hostGaugeTimeseriesQuery", () => {
	it("groups CPU and memory by every spelling of the state key", () => {
		const cpu = compileUnsafe(
			hostGaugeTimeseriesQuery({
				hostName: "h",
				metricName: "system.cpu.utilization",
				groupByAttributeKey: "state",
			}),
			baseParams,
		).sql
		expect(cpu).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['cpu.mode'], ''), coalesce(nullIf(metrics_gauge.Attributes['system.cpu.state'], ''), metrics_gauge.Attributes['state'])) AS attributeValue",
		)
		const load = compileUnsafe(
			hostGaugeTimeseriesQuery({
				hostName: "h",
				metricName: "system.cpu.load_average.15m",
				groupByAttributeKey: "state",
			}),
			baseParams,
		).sql
		expect(load).not.toContain("system.cpu.state")
	})
})

describe("hostNetworkTimeseriesQuery", () => {
	const { sql } = compileUnsafe(hostNetworkTimeseriesQuery({ hostName: "h" }), baseParams)

	it("reads at least ten minutes before the range so the first bucket has a previous sample", () => {
		expect
			.soft(sql)
			.toContain("metrics_sum.TimeUnix >= '2024-01-01 00:00:00' - INTERVAL greatest(60, 600) SECOND")
		expect.soft(sql).toContain("deltas.TimeUnix >= '2024-01-01 00:00:00'")

		// leaves out loopback, under any spelling of the interface
		expect
			.soft(sql)
			.toContain(
				"coalesce(nullIf(metrics_sum.Attributes['network.interface.name'], ''), coalesce(nullIf(metrics_sum.Attributes['system.device.name'], ''), coalesce(nullIf(metrics_sum.Attributes['system.device'], ''), metrics_sum.Attributes['device']))) NOT IN ('lo', 'lo0')",
			)

		// never sums the raw cumulative value
		expect.soft(sql).not.toContain("sum(metrics_sum.Value)")
		expect.soft(sql).toContain("MetricName = 'system.network.io'")
	})
})

it("listPodsQuery", () => {
	// Scopes filter on aggregates, which a WHERE over raw rows cannot express.
	{
		// filters the saturated scope outside the grouping
		const { sql } = compileUnsafe(listPodsQuery({ scope: "saturated" }), baseParams)
		expect.soft(sql).toContain("GROUP BY podName) AS pods")
		expect.soft(sql).toContain("AND pods.saturation >= 0.9")
	}
	{
		// scopes the lifecycle relative to the window end, not wall-clock now
		const { sql } = compileUnsafe(listPodsQuery({ lifecycle: "ended" }), baseParams)
		expect.soft(sql).toContain("WHERE pods.lastSeen < '2024-01-02 00:00:00' - INTERVAL 300 SECOND")
		expect.soft(sql).not.toMatch(/__PARAM_\w+__/)
	}
	{
		// emits no scope predicate when none is asked for
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect.soft(sql).not.toContain("saturation >= 0.9")
		expect.soft(sql).not.toContain("cpuUsagePeak > 0")
	}
})

describe("listPodsSummaryQuery", () => {
	// The browse band deliberately passes only the *scope* (cluster/env) so it can
	// show what the row filters excluded, but the query itself accepts the full
	// filter set so callers that do want an exact match can ask for one.
	it("accepts the same filter set as the list", () => {
		const { sql } = compileUnsafe(
			listPodsSummaryQuery({ namespaces: ["payments"], search: "api" }),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] IN ('payments')")
		expect(sql).toContain(
			"positionCaseInsensitive(metrics_gauge.ResourceAttributes['k8s.pod.name'], 'api') > 0",
		)
		expect(sql).toContain("OrgId = 'org_1'")
	})
})

describe("listPodsQuery owner filter", () => {
	it("matches a workload name of any kind when no kind is given", () => {
		const { sql } = compileUnsafe(listPodsQuery({ workloadName: "db" }), baseParams)
		expect.soft(sql).toContain("Resource['k8s.deployment.name'] = 'db'")
		expect.soft(sql).toContain("Resource['k8s.statefulset.name'] = 'db'")
		expect.soft(sql).toContain("Resource['k8s.job.name'] = 'db'")
	})

	it("keeps every pod of a kind when no name is given", () => {
		const { sql } = compileUnsafe(listPodsQuery({ workloadKind: "statefulset" }), baseParams)
		expect.soft(sql).toContain("Resource['k8s.statefulset.name'] != ''")
		expect.soft(sql).not.toContain("k8s.deployment.name'] != ''")
	})
})

describe("podFacetsQuery", () => {
	it("scans only the single probe metric, not the full pod metric set", () => {
		const { sql } = compileUnionUnsafe(podFacetsQuery({}), baseParams)
		expect(sql).not.toContain("k8s.pod.cpu_limit_utilization")
		expect(sql).not.toContain("k8s.pod.cpu_request_utilization")
		expect(sql).not.toContain("k8s.pod.memory_limit_utilization")
		expect(sql).not.toContain("k8s.pod.memory_request_utilization")
	})
})

describe("podRestartsQuery", () => {
	it("reads the running total per container and scopes to the org and window", () => {
		const { sql } = compileUnsafe(podRestartsQuery({}), baseParams)
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain(
			"greatest(argMax(infra_points.Value, infra_points.TimeUnix) - argMin(infra_points.Value, infra_points.TimeUnix), 0)",
		)
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(
				`${table}.MetricName IN ('k8s.container.restarts', 'k8s.container.restart.count', 'k8s.container.restart_count')`,
			)
			expect(sql).toContain(
				`transform(${table}.MetricName, ['k8s.container.restart.count', 'k8s.container.restart_count'], ['k8s.container.restarts', 'k8s.container.restarts'], ${table}.MetricName) AS MetricName`,
			)
		}
		expect(sql).toMatch(/GROUP BY podName, namespace, containerName/)
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})
})

describe("listNodesQuery", () => {
	it("groups by nodeName and clusterName so same-named nodes in different clusters stay separate", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toMatch(/GROUP BY nodeName, clusterName/)
		expect(sql).toContain(
			"arrayElement(infra_points.ResourceAttributes, 'k8s.cluster.name') AS clusterName",
		)
		expect(sql).not.toContain("anyIf(arrayElement(infra_points.ResourceAttributes, 'k8s.cluster.name')")
	})
})

describe("nodeFacetsQuery", () => {
	it("scans only k8s.node.cpu.usage, not k8s.node.uptime, and counts distinct (cluster, node) pairs", () => {
		const { sql } = compileUnionUnsafe(nodeFacetsQuery({}), baseParams)
		expect(sql).not.toContain("k8s.node.uptime")
		expect(sql).toContain(
			"uniq(tuple(metrics_gauge.ResourceAttributes['k8s.cluster.name'], metrics_gauge.ResourceAttributes['k8s.node.name'])) AS count",
		)
	})
})

describe("nodeDetailSummaryQuery", () => {
	it("reads the newest uptime, not the longest one from before a reboot", () => {
		const { sql } = compileUnsafe(nodeDetailSummaryQuery({ nodeName: "worker-1" }), baseParams)
		expect(sql).toMatch(
			/ifNull\(ifNotFinite\(argMaxIf\([^()]*Value, [^()]*TimeUnix, [^()]*'k8s\.node\.uptime'\), 0\), 0\) AS uptime/,
		)
	})

	it("groups by nodeName and clusterName and scopes to clusterName when provided", () => {
		const scoped = compileUnsafe(
			nodeDetailSummaryQuery({ nodeName: "worker-1", clusterName: "prod-a" }),
			baseParams,
		).sql
		expect(scoped).toContain("ResourceAttributes['k8s.cluster.name'] = 'prod-a'")
		expect(scoped).toContain(
			"arrayElement(infra_points.ResourceAttributes, 'k8s.cluster.name') AS clusterName",
		)
		expect(scoped).toMatch(/GROUP BY nodeName, clusterName/)

		const untagged = compileUnsafe(
			nodeDetailSummaryQuery({ nodeName: "worker-1", clusterName: "" }),
			baseParams,
		).sql
		expect(untagged).toContain("ResourceAttributes['k8s.cluster.name'] = ''")

		const unscoped = compileUnsafe(nodeDetailSummaryQuery({ nodeName: "worker-1" }), baseParams).sql
		expect(unscoped).not.toContain("ResourceAttributes['k8s.cluster.name'] =")
		expect(unscoped).toMatch(/GROUP BY nodeName, clusterName/)
	})
})

it("nodeGaugeTimeseriesQuery", () => {
	// divides usage by allocatable per bucket and requires both usage samples and positive capacity
	const { sql } = compileUnsafe(
		nodeGaugeTimeseriesQuery({
			nodeName: "node-7",
			clusterName: "prod-a",
			metricName: "k8s.node.memory.working_set",
			capacityMetricName: "k8s.node.allocatable_memory",
		}),
		baseParams,
	)
	expect.soft(sql).toContain("ResourceAttributes['k8s.cluster.name'] = 'prod-a'")
	expect
		.soft(sql)
		.toContain(
			"MetricName IN ('k8s.node.memory.working_set', 'k8s.node.allocatable_memory', 'k8s.node.memory.allocatable', 'k8s.node.allocatable.memory')",
		)
	expect
		.soft(sql)
		.toMatch(
			/working_set'\), 0\), 0\) \/ ifNotFinite\(maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\), 0\), 0\) AS avgValue/,
		)
	expect.soft(sql).toMatch(/HAVING countIf\([^)]*'k8s\.node\.memory\.working_set'\) > 0/)
	expect.soft(sql).toMatch(/maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\) > 0/)

	// supports explicit empty clusterName and omits the filter when undefined
	const untagged = compileUnsafe(
		nodeGaugeTimeseriesQuery({
			nodeName: "node-7",
			clusterName: "",
			metricName: "k8s.node.cpu.usage",
		}),
		baseParams,
	).sql
	expect.soft(untagged).toContain("ResourceAttributes['k8s.cluster.name'] = ''")

	const unscoped = compileUnsafe(
		nodeGaugeTimeseriesQuery({
			nodeName: "node-7",
			metricName: "k8s.node.cpu.usage",
		}),
		baseParams,
	).sql
	expect.soft(unscoped).not.toContain("ResourceAttributes['k8s.cluster.name']")
})

describe("workloadFacetsQuery", () => {
	it("scans only the single probe metric, not the full pod metric set", () => {
		const { sql } = compileUnionUnsafe(workloadFacetsQuery({ kind: "deployment" }), baseParams)
		expect(sql).not.toContain("k8s.pod.memory_limit_utilization")
		expect(sql).not.toContain("k8s.pod.cpu_request_utilization")
	})
})

// A pod with no CPU limit set emits no `cpu_limit_utilization` samples at all,
// so `avgIf`/`maxIf` over that family returns `nan` — which ClickHouse
// serializes as JSON `null`, failing the numeric row schema and 502-ing the
// whole page rather than the one row. Every conditional aggregate here has to
// carry its `ifNotFinite` guard, so this sweeps them rather than spot-checking.
describe("conditional aggregates are NaN-guarded", () => {
	const queries: ReadonlyArray<[string, string]> = [
		["listHostsQuery", compileUnsafe(listHostsQuery({}), baseParams).sql],
		["hostDetailSummaryQuery", compileUnsafe(hostDetailSummaryQuery({ hostName: "h1" }), baseParams).sql],
		["listPodsQuery", compileUnsafe(listPodsQuery({}), baseParams).sql],
		["listPodsSummaryQuery", compileUnsafe(listPodsSummaryQuery({}), baseParams).sql],
		["podDetailSummaryQuery", compileUnsafe(podDetailSummaryQuery({ podName: "p1" }), baseParams).sql],
		["listNodesQuery", compileUnsafe(listNodesQuery({}), baseParams).sql],
		["nodeDetailSummaryQuery", compileUnsafe(nodeDetailSummaryQuery({ nodeName: "n1" }), baseParams).sql],
		["listWorkloadsQuery", compileUnsafe(listWorkloadsQuery({ kind: "deployment" }), baseParams).sql],
		[
			"workloadDetailSummaryQuery",
			compileUnsafe(workloadDetailSummaryQuery({ kind: "deployment", workloadName: "w1" }), baseParams)
				.sql,
		],
	]

	it("wraps every avgIf/maxIf in ifNotFinite", () => {
		for (const [name, sql] of queries) {
			const unguarded = Arr.fromIterable(Str.matchAll(/(?:^|[^(])\b(avgIf|maxIf)\(/g)(sql))
			expect(unguarded, `unguarded conditional aggregate in ${name}`).toEqual([])
			expect
				.soft(sql, `${name} wraps every avgIf/maxIf in ifNotFinite`)
				.toMatch(/ifNotFinite\((?:avgIf|maxIf)\(/)
		}
	})
})

// The probe runs on every page load, gating which Infrastructure rows the
// sidebar shows. Its whole justification is being cheaper than the list
// queries — an aggregate anywhere in it reads the full match set before the
// LIMIT can trim anything, which would quietly undo that.
describe("infraPresenceQuery", () => {
	const { sql } = compileUnionUnsafe(infraPresenceQuery(), baseParams)

	it("short-circuits each branch instead of aggregating", () => {
		expect(sql).not.toMatch(/\b(count|uniq|sum|avg|max|min)\w*\(/)
		expect(Arr.fromIterable(Str.matchAll(/LIMIT 1/g)(sql))).toHaveLength(5)
	})
})

// Rows reach callers through `decodeRows`. A query whose row schema is not
// derived passes rows through untouched, and its timestamps would stay strings
// behind a `DateTime.Utc` type.
describe("infra rows decode timestamps to DateTime.Utc", () => {
	const timestamped = {
		listHostsQuery: () => compile(listHostsQuery(), baseParams),
		hostDetailSummaryQuery: () => compile(hostDetailSummaryQuery({ hostName: "h" }), baseParams),
		hostGaugeTimeseriesQuery: () =>
			compile(hostGaugeTimeseriesQuery({ hostName: "h", metricName: "m" }), baseParams),
		hostNetworkTimeseriesQuery: () => compile(hostNetworkTimeseriesQuery({ hostName: "h" }), baseParams),
		hostFilesystemTimeseriesQuery: () =>
			compile(hostFilesystemTimeseriesQuery({ hostName: "h" }), baseParams),
		listPodsQuery: () => compile(listPodsQuery(), baseParams),
		podDetailSummaryQuery: () => compile(podDetailSummaryQuery({ podName: "p" }), baseParams),
		podGaugeTimeseriesQuery: () =>
			compile(podGaugeTimeseriesQuery({ podName: "p", metricName: "k8s.pod.cpu.usage" }), baseParams),
		listNodesQuery: () => compile(listNodesQuery(), baseParams),
		nodeDetailSummaryQuery: () => compile(nodeDetailSummaryQuery({ nodeName: "n" }), baseParams),
		nodeGaugeTimeseriesQuery: () =>
			compile(
				nodeGaugeTimeseriesQuery({ nodeName: "n", metricName: "k8s.node.cpu.usage" }),
				baseParams,
			),
		listWorkloadsQuery: () => compile(listWorkloadsQuery({ kind: "deployment" }), baseParams),
		workloadDetailSummaryQuery: () =>
			compile(workloadDetailSummaryQuery({ kind: "deployment", workloadName: "w" }), baseParams),
		workloadGaugeTimeseriesQuery: () =>
			compile(
				workloadGaugeTimeseriesQuery({
					kind: "deployment",
					workloadName: "w",
					metricName: "k8s.pod.cpu.usage",
				}),
				baseParams,
			),
	}

	for (const [name, compileQuery] of Rec.toEntries(timestamped)) {
		it.effect(`${name} derives its row schema`, () =>
			Effect.gen(function* () {
				const compiled = yield* compileQuery()
				expect(compiled.rowSchemaSource).toBe("derived")
			}),
		)
	}
})
