import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Record as Rec, Array as Arr, String as Str } from "effect"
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

describe("listHostsQuery", () => {
	it("scopes to the org with every param bound", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("derives cpuPct from the idle share", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		// Current semconv `cpu.mode`, the deprecated `system.cpu.state` (OTel JS host-metrics), the receiver's `state`.
		expect(sql).toContain(
			"coalesce(nullIf(arrayElement(host_partials.Point, 'cpu.mode'), ''), coalesce(nullIf(arrayElement(host_partials.Point, 'system.cpu.state'), ''), arrayElement(host_partials.Point, 'state'))) = 'idle'",
		)
		expect(sql).not.toContain("'state') != 'idle'")
		expect(sql).toMatch(/greatest\(1 - ifNotFinite\(sumIf\(host_partials\.Total, /)
	})

	// The receiver sends usage bytes by default; utilization is opt-in.
	it("reads disk from usage bytes split by either state key, and from utilization", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		expect(sql).toContain("metrics_sum.MetricName IN ('system.filesystem.usage')")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.Attributes['system.filesystem.state'], ''), metrics_sum.Attributes['state']) IN ('used', 'free')",
		)
		expect(sql).toContain(
			"coalesce(nullIf(infra_metrics_hourly.Point['system.filesystem.state'], ''), infra_metrics_hourly.Point['state']) IN ('used', 'free')",
		)
		expect(sql).toContain("metrics_gauge.MetricName IN ('system.filesystem.utilization')")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['system.filesystem.state'], ''), metrics_gauge.Attributes['state']) IN ('used', '')",
		)
		// A raw and a rollup branch for each of the two metrics.
		expect(Arr.fromIterable(Str.matchAll(/NOT IN \('squashfs'/g)(sql))).toHaveLength(4)
	})

	it("scopes every branch to the org and the host search", () => {
		const { sql } = compileUnsafe(listHostsQuery({ search: "web" }), baseParams)
		const branches = Arr.fromIterable(
			Str.matchAll(/\bFROM (metrics_sum|metrics_gauge|infra_metrics_hourly)\b/g)(sql),
		)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(branches.length)
		// The hosts page reads the search in its raw and rollup branches, and again wherever disk reads it.
		expect(sql).toContain(
			"positionCaseInsensitive(metrics_gauge.ResourceAttributes['host.name'], 'web') > 0",
		)
		expect(sql).toContain(
			"positionCaseInsensitive(infra_metrics_hourly.Resource['host.name'], 'web') > 0",
		)
	})

	// The receiver emits cores and memory bytes as sums, a Prometheus-shaped shipper as gauges, and
	// neither sends a memory total: it is average used bytes ÷ average used share, one row per host.
	it("reads cores and used memory bytes from both metric tables, aggregated per host", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(
				`${table}.MetricName IN ('system.cpu.logical.count', 'system.memory.usage', 'system.memory.utilization')`,
			)
		}
		expect(sql).toContain("infra_metrics_hourly.MetricType IN ('sum', 'gauge')")
		expect(sql).toContain(
			"sumIf(absolute_partials.Total, (absolute_partials.MetricName = 'system.memory.utilization' AND coalesce(nullIf(arrayElement(absolute_partials.Point, 'system.memory.state'), ''), arrayElement(absolute_partials.Point, 'state')) = 'used'))",
		)
		expect(sql).toContain("ifNull(ifNotFinite(absolute.memoryTotalBytes, 0), 0) AS memoryTotalBytes")
	})

	it("reads disk only for the page's hosts, one latest value per mount", () => {
		const { sql } = compileUnsafe(listHostsQuery({ limit: 10, offset: 20 }), baseParams)
		// Disk (four branches) and the counted cores (two tables) read only the page's hosts.
		expect(Arr.fromIterable(Str.matchAll(/\['host\.name'\] IN \(SELECT/g)(sql))).toHaveLength(6)
		expect(Arr.fromIterable(Str.matchAll(/LIMIT 10\s+OFFSET 20/g)(sql))).toHaveLength(7)
		// The counted cores are Float64 like the reported ones: ClickHouse has no supertype for UInt64 and
		// Float64 in the `if` that picks between them (chDB accepts it, the warehouse does not).
		expect(sql).toContain("toFloat64(uniqExact(core_points.core)) AS cpuCores")
		expect(sql).toContain("argMax(usage_partials.Latest, usage_partials.LastSeen) AS bytes")
		expect(sql).toContain(
			"argMax(utilization_partials.Latest, utilization_partials.LastSeen) AS usedFraction",
		)
	})

	// Bytes stand beside a percent only from the reading it came from: a newer utilization reading
	// (no bytes), a used/free pair from two scrapes, or one state alone leaves the percent alone; on a
	// timestamp tie the reading with bytes gives the percent.
	it("gives disk bytes only from the reading the percent comes from", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		expect(sql).toContain(
			"argMaxIf(mount_readings.sampleTime, mount_readings.sampleTime, mount_readings.totalBytes > 0) AS bytesTime",
		)
		for (const column of ["usedBytes", "totalBytes"]) {
			expect(sql).toContain(
				`if(current_mounts.bytesTime = current_mounts.sampleTime, current_mounts.${column}, 0)`,
			)
		}
		expect(sql).toContain(
			"if((min(latest_usage.sampleTime) = max(latest_usage.sampleTime) AND count() = 2), ifNull(ifNotFinite(sum(latest_usage.bytes), 0), 0), 0) AS totalBytes",
		)
		expect(sql).toContain(
			"argMax(mount_readings.usedFraction, tuple(mount_readings.sampleTime, mount_readings.totalBytes)) AS usedFraction",
		)
	})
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

	for (const [name, sql] of Rec.toEntries(compiledSql)) {
		it(`${name} scopes both metric branches to the org and the host`, () => {
			expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
			expect(
				Arr.fromIterable(Str.matchAll(/ResourceAttributes\['host\.name'\] = 'h'/g)(sql)),
			).toHaveLength(2)
		})
	}
})

describe("hostGaugeTimeseriesQuery", () => {
	it("keeps every state of a breakdown metric", () => {
		const { sql } = compileUnsafe(
			hostGaugeTimeseriesQuery({
				hostName: "h",
				metricName: "system.cpu.utilization",
				groupByAttributeKey: "state",
			}),
			baseParams,
		)
		expect(sql).not.toContain("Attributes['state'] =")
	})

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
		expect(sql).toContain(
			"metrics_sum.TimeUnix >= '2024-01-01 00:00:00' - INTERVAL greatest(60, 600) SECOND",
		)
		expect(sql).toContain("deltas.TimeUnix >= '2024-01-01 00:00:00'")
	})

	it("leaves out loopback, under any spelling of the interface", () => {
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.Attributes['network.interface.name'], ''), coalesce(nullIf(metrics_sum.Attributes['system.device.name'], ''), coalesce(nullIf(metrics_sum.Attributes['system.device'], ''), metrics_sum.Attributes['device']))) NOT IN ('lo', 'lo0')",
		)
	})

	it("splits by either spelling of the direction", () => {
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.Attributes['network.io.direction'], ''), metrics_sum.Attributes['direction']) AS direction",
		)
	})

	it("never sums the raw cumulative value", () => {
		expect(sql).not.toContain("sum(metrics_sum.Value)")
		expect(sql).toContain("MetricName = 'system.network.io'")
	})
})

describe("listPodsQuery", () => {
	it("defaults to worst-first: peak saturation, then peak CPU for unlimited pods", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).toContain(
			"greatest(ifNull(ifNotFinite(maxIf(pod_partials.Peak, pod_partials.MetricName = 'k8s.pod.cpu_limit_utilization'), 0), 0), ifNull(ifNotFinite(maxIf(pod_partials.Peak, pod_partials.MetricName IN ('k8s.pod.memory_limit_utilization', 'k8s.pod.memory.limit.utilization')), 0), 0)) AS saturation",
		)
		expect(sql).toContain("ORDER BY saturation DESC, cpuUsagePeak DESC, podName ASC")
		expect(sql).not.toContain("ORDER BY lastSeen")
	})

	// The kubelet sends the share, not the limit: under one limit usage ÷ share agrees at the highest
	// sample, the lowest and the total, and every usage sample has its share. Same pass as the row.
	it("derives each limit from usage ÷ share, only while the highest, lowest and total agree", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).not.toContain("JOIN")
		// Semconv's memory share divides the working set, so it pairs with that, not the usage.
		for (const [usage, share] of [
			["k8s.pod.memory.usage", "k8s.pod.memory_limit_utilization"],
			["k8s.pod.memory.working_set", "k8s.pod.memory.limit.utilization"],
			["k8s.pod.cpu.usage", "k8s.pod.cpu_limit_utilization"],
		] as const) {
			const u = `pod_partials.MetricName = '${usage}'`
			const s = `pod_partials.MetricName = '${share}'`
			expect(sql).toContain(
				`ifNotFinite(sumIf(pod_partials.PositiveTotal, ${u}) / sumIf(pod_partials.PositiveTotal, ${s}), 0)`,
			)
			expect(sql).toContain(
				`ifNotFinite(minIf(pod_partials.PositiveFloor, ${u}) / minIf(pod_partials.PositiveFloor, ${s}), 0)`,
			)
			expect(sql).toContain(
				`sumIf(pod_partials.PositiveSamples, ${u}) = sumIf(pod_partials.PositiveSamples, ${s})`,
			)
		}
		expect(sql).toContain(
			"MetricName IN ('k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu.limit.utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.cpu.request.utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.limit.utilization', 'k8s.pod.memory.request.utilization', 'k8s.pod.memory.usage', 'k8s.pod.memory.working_set')",
		)
	})

	it("selects peaks alongside averages so a row can show avg → peak", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).toContain(
			"ifNull(ifNotFinite(sumIf(pod_partials.Total, pod_partials.MetricName = 'k8s.pod.cpu.usage') / sumIf(pod_partials.Samples, pod_partials.MetricName = 'k8s.pod.cpu.usage'), 0), 0) AS cpuUsage",
		)
		expect(sql).toContain(
			"ifNull(ifNotFinite(maxIf(pod_partials.Peak, pod_partials.MetricName = 'k8s.pod.cpu.usage'), 0), 0) AS cpuUsagePeak",
		)
	})

	it("honours an explicit sort key and never drops the tiebreak", () => {
		const { sql } = compileUnsafe(listPodsQuery({ sortBy: "cpuUsage", sortDir: "asc" }), baseParams)
		expect(sql).toContain("ORDER BY cpuUsage ASC, cpuUsagePeak DESC, podName ASC")
	})

	it("does not repeat the sort key in the tiebreak", () => {
		const { sql } = compileUnsafe(listPodsQuery({ sortBy: "podName" }), baseParams)
		// podName defaults to ascending and must appear exactly once.
		expect(sql).toContain("ORDER BY podName ASC, cpuUsagePeak DESC")
		expect(Arr.fromIterable(Str.matchAll(/podName (ASC|DESC)/g)(sql))).toHaveLength(1)
	})

	it("applies search and single-node legacy filters", () => {
		const { sql } = compileUnsafe(
			listPodsQuery({
				search: "auth",
				namespaces: ["prod"],
				nodeNames: ["node-7"],
			}),
			baseParams,
		)
		expect(sql).toContain(
			"positionCaseInsensitive(metrics_gauge.ResourceAttributes['k8s.pod.name'], 'auth') > 0",
		)
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] IN ('prod')")
		expect(sql).toContain("ResourceAttributes['k8s.node.name'] IN ('node-7')")
	})

	it("applies multi-value array filters with IN clauses", () => {
		const { sql } = compileUnsafe(
			listPodsQuery({
				namespaces: ["prod", "stage"],
				nodeNames: ["node-1", "node-2"],
				clusters: ["c1"],
				deployments: ["api", "web"],
				environments: ["production"],
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] IN ('prod', 'stage')")
		expect(sql).toContain("ResourceAttributes['k8s.node.name'] IN ('node-1', 'node-2')")
		expect(sql).toContain("ResourceAttributes['k8s.cluster.name'] IN ('c1')")
		expect(sql).toContain("ResourceAttributes['k8s.deployment.name'] IN ('api', 'web')")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.ResourceAttributes['deployment.environment.name'], ''), metrics_gauge.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})

	it("filters by pod, statefulset, daemonset, and job names when arrays present", () => {
		const { sql } = compileUnsafe(
			listPodsQuery({
				podNames: ["pod-a"],
				statefulsets: ["sts-x"],
				daemonsets: ["ds-y"],
				jobs: ["job-z"],
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.pod.name'] IN")
		expect(sql).toContain("ResourceAttributes['k8s.statefulset.name'] IN")
		expect(sql).toContain("ResourceAttributes['k8s.daemonset.name'] IN")
		expect(sql).toContain("ResourceAttributes['k8s.job.name'] IN")
	})

	it("applies workload filter when both kind+name supplied (legacy)", () => {
		const { sql } = compileUnsafe(
			listPodsQuery({
				workloadKind: "deployment",
				workloadName: "checkout",
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.deployment.name'] = 'checkout'")
	})

	it("respects custom limit/offset", () => {
		const { sql } = compileUnsafe(listPodsQuery({ limit: 50, offset: 25 }), baseParams)
		expect(sql).toContain("LIMIT 50")
		expect(sql).toContain("OFFSET 25")
	})

	// Scopes filter on aggregates, which a WHERE over raw rows cannot express.
	it("filters the saturated scope outside the grouping", () => {
		const { sql } = compileUnsafe(listPodsQuery({ scope: "saturated" }), baseParams)
		expect(sql).toContain("GROUP BY podName) AS pods")
		expect(sql).toContain("AND pods.saturation >= 0.9")
	})

	it("treats a pod with no limit metrics as unbounded, not as healthy", () => {
		const { sql } = compileUnsafe(listPodsQuery({ scope: "unbounded" }), baseParams)
		expect(sql).toContain("AND (pods.saturation = 0 AND pods.cpuUsagePeak > 0)")
	})

	// Ending is the normal end of a pod's life on an autoscaled fleet, so the
	// list must not lead with pods that no longer exist.
	it("lists only live pods by default", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).toContain("WHERE pods.lastSeen >= '2024-01-02 00:00:00' - INTERVAL 300 SECOND")
	})

	it("scopes the lifecycle relative to the window end, not wall-clock now", () => {
		const { sql } = compileUnsafe(listPodsQuery({ lifecycle: "ended" }), baseParams)
		expect(sql).toContain("WHERE pods.lastSeen < '2024-01-02 00:00:00' - INTERVAL 300 SECOND")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("drops the lifecycle predicate entirely for the whole window", () => {
		const { sql } = compileUnsafe(listPodsQuery({ lifecycle: "all" }), baseParams)
		expect(sql).not.toContain("lastSeen >=")
		expect(sql).not.toContain("lastSeen <")
	})

	it("emits no scope predicate when none is asked for", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).not.toContain("saturation >= 0.9")
		expect(sql).not.toContain("cpuUsagePeak > 0")
	})
})

describe("listPodsSummaryQuery", () => {
	it("aggregates per pod first so the band counts are exact, not HLL estimates", () => {
		const { sql } = compileUnsafe(listPodsSummaryQuery({}), baseParams)
		expect(sql).toContain("GROUP BY podName")
		expect(sql).toContain(
			"countIf(pods.lastSeen >= '2024-01-02 00:00:00' - INTERVAL 300 SECOND) AS livePods",
		)
		expect(sql).toContain(
			"countIf(pods.lastSeen < '2024-01-02 00:00:00' - INTERVAL 300 SECOND) AS endedPods",
		)
		expect(sql).not.toContain("uniq(")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	// A pod that sends only memory bytes is a row in the list, so the band counts it too.
	it("reads the same metric set as the list", () => {
		const { sql } = compileUnsafe(listPodsSummaryQuery({}), baseParams)
		expect(sql).toContain(
			"MetricName IN ('k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu.limit.utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.cpu.request.utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.limit.utilization', 'k8s.pod.memory.request.utilization', 'k8s.pod.memory.usage', 'k8s.pod.memory.working_set')",
		)
	})

	// The band's buckets are the list's denominator, so they have to count the
	// same slice of the fleet the list is showing — live, by default.
	it("counts the saturation buckets within the requested lifecycle", () => {
		const { sql } = compileUnsafe(listPodsSummaryQuery({}), baseParams)
		expect(sql).toContain(
			"countIf((pods.lastSeen >= '2024-01-02 00:00:00' - INTERVAL 300 SECOND AND pods.saturation >= 0.9)) AS saturatedPods",
		)
	})

	it("counts every bucket over the whole window when lifecycle is all", () => {
		const { sql } = compileUnsafe(listPodsSummaryQuery({ lifecycle: "all" }), baseParams)
		expect(sql).toContain("countIf(pods.saturation >= 0.9) AS saturatedPods")
	})

	it("counts unbounded pods as burning CPU with no limit samples at all", () => {
		const { sql } = compileUnsafe(listPodsSummaryQuery({ lifecycle: "all" }), baseParams)
		expect(sql).toContain("countIf((pods.limitSamples = 0 AND pods.cpuUsagePeak > 0)) AS unboundedPods")
	})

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

describe("podFacetsQuery", () => {
	it("propagates active filters into facet counts", () => {
		const { sql } = compileUnionUnsafe(podFacetsQuery({ namespaces: ["prod"] }), baseParams)
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] IN ('prod')")
	})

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

	it("narrows to the page's pods, a namespace and a workload", () => {
		const { sql } = compileUnsafe(
			podRestartsQuery({
				podNames: ["api-1", "api-2"],
				namespace: "backend",
				workloadKind: "statefulset",
				workloadName: "db",
				limit: 500,
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.statefulset.name'] = 'db'")
		expect(sql).toContain("LIMIT 500")
	})

	it("skips the pod-name filter for an empty page rather than emitting IN ()", () => {
		const { sql } = compileUnsafe(podRestartsQuery({ podNames: [] }), baseParams)
		expect(sql).not.toMatch(/IN \(\s*\)/)
	})
})

describe("podGaugeTimeseriesQuery", () => {
	it("buckets by toStartOfInterval and filters by metric name", () => {
		const { sql } = compileUnsafe(
			podGaugeTimeseriesQuery({
				podName: "pod-xyz",
				metricName: "k8s.pod.cpu.usage",
			}),
			baseParams,
		)
		expect(sql).toContain("INTERVAL 60 SECOND")
	})
})

describe("listNodesQuery", () => {
	it("joins kubelet usage with k8s_cluster allocatable capacity", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toContain(
			"MetricName IN ('k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.cpu.allocatable', 'k8s.node.allocatable.cpu', 'k8s.node.allocatable_memory', 'k8s.node.memory.allocatable', 'k8s.node.allocatable.memory')",
		)
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).toContain(
			"ifNotFinite(maxIf(infra_points.Value, infra_points.MetricName = 'k8s.node.allocatable_cpu'), 0) AS cpuAllocatable",
		)
		expect(sql).toContain(
			"ifNotFinite(maxIf(infra_points.Value, infra_points.MetricName = 'k8s.node.allocatable_memory'), 0) AS memoryAllocatable",
		)
		expect(sql).toMatch(
			/k8s\.node\.cpu\.usage'\), 0\), 0\) \/ ifNotFinite\(maxIf\([^)]*'k8s\.node\.allocatable_cpu'\), 0\)[^\n]*AS cpuUtilization/,
		)
		expect(sql).toMatch(
			/k8s\.node\.memory\.working_set'\), 0\), 0\) \/ ifNotFinite\(maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\)[^\n]*AS memoryUtilization/,
		)
	})

	it("reads string attributes from whichever receiver set them", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toContain(
			"anyIf(arrayElement(infra_points.ResourceAttributes, 'k8s.kubelet.version'), arrayElement(infra_points.ResourceAttributes, 'k8s.kubelet.version') != '') AS kubeletVersion",
		)
	})

	it("drops nodes that only k8s_cluster reports", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toContain("HAVING countIf(infra_points.MetricName = 'k8s.node.cpu.usage') > 0")
	})

	it("groups by nodeName and clusterName so same-named nodes in different clusters stay separate", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toMatch(/GROUP BY nodeName, clusterName/)
		expect(sql).toContain(
			"arrayElement(infra_points.ResourceAttributes, 'k8s.cluster.name') AS clusterName",
		)
		expect(sql).not.toContain("anyIf(arrayElement(infra_points.ResourceAttributes, 'k8s.cluster.name')")
	})

	it("applies cluster/environment array filters", () => {
		const { sql } = compileUnsafe(
			listNodesQuery({
				clusters: ["c1", "c2"],
				environments: ["production"],
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.cluster.name'] IN")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.ResourceAttributes['deployment.environment.name'], ''), metrics_gauge.ResourceAttributes['deployment.environment']) IN",
		)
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

describe("nodeGaugeTimeseriesQuery", () => {
	it("divides usage by allocatable per bucket and requires both usage samples and positive capacity", () => {
		const { sql } = compileUnsafe(
			nodeGaugeTimeseriesQuery({
				nodeName: "node-7",
				clusterName: "prod-a",
				metricName: "k8s.node.memory.working_set",
				capacityMetricName: "k8s.node.allocatable_memory",
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.cluster.name'] = 'prod-a'")
		expect(sql).toContain(
			"MetricName IN ('k8s.node.memory.working_set', 'k8s.node.allocatable_memory', 'k8s.node.memory.allocatable', 'k8s.node.allocatable.memory')",
		)
		expect(sql).toMatch(
			/working_set'\), 0\), 0\) \/ ifNotFinite\(maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\), 0\), 0\) AS avgValue/,
		)
		expect(sql).toMatch(/HAVING countIf\([^)]*'k8s\.node\.memory\.working_set'\) > 0/)
		expect(sql).toMatch(/maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\) > 0/)
	})

	it("supports explicit empty clusterName and omits the filter when undefined", () => {
		const untagged = compileUnsafe(
			nodeGaugeTimeseriesQuery({
				nodeName: "node-7",
				clusterName: "",
				metricName: "k8s.node.cpu.usage",
			}),
			baseParams,
		).sql
		expect(untagged).toContain("ResourceAttributes['k8s.cluster.name'] = ''")

		const unscoped = compileUnsafe(
			nodeGaugeTimeseriesQuery({
				nodeName: "node-7",
				metricName: "k8s.node.cpu.usage",
			}),
			baseParams,
		).sql
		expect(unscoped).not.toContain("ResourceAttributes['k8s.cluster.name']")
	})
})

describe("listWorkloadsQuery", () => {
	it("keeps same-named workloads in different namespaces/clusters apart", () => {
		const { sql } = compileUnsafe(listWorkloadsQuery({ kind: "deployment" }), baseParams)
		expect(sql).toMatch(/GROUP BY workloadName, namespace, clusterName/)
		expect(sql).not.toContain("any(metrics_gauge.ResourceAttributes['k8s.namespace.name'])")
	})

	it("uses the right attribute for statefulset and daemonset", () => {
		const sts = compileUnsafe(listWorkloadsQuery({ kind: "statefulset" }), baseParams).sql
		expect(sts).toContain("ResourceAttributes['k8s.statefulset.name']")
		const ds = compileUnsafe(listWorkloadsQuery({ kind: "daemonset" }), baseParams).sql
		expect(ds).toContain("ResourceAttributes['k8s.daemonset.name']")
	})

	it("applies workloadNames + namespaces + clusters filters", () => {
		const { sql } = compileUnsafe(
			listWorkloadsQuery({
				kind: "deployment",
				workloadNames: ["api"],
				namespaces: ["prod"],
				clusters: ["c1"],
				environments: ["production"],
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.deployment.name'] IN ('api')")
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] IN ('prod')")
		expect(sql).toContain("ResourceAttributes['k8s.cluster.name'] IN ('c1')")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.ResourceAttributes['deployment.environment.name'], ''), metrics_gauge.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})
})

describe("workloadFacetsQuery", () => {
	it("scans only the single probe metric, not the full pod metric set", () => {
		const { sql } = compileUnionUnsafe(workloadFacetsQuery({ kind: "deployment" }), baseParams)
		expect(sql).not.toContain("k8s.pod.memory_limit_utilization")
		expect(sql).not.toContain("k8s.pod.cpu_request_utilization")
	})
})

describe("workloadGaugeTimeseriesQuery", () => {
	it("aggregates across pods when groupByPod = false", () => {
		const { sql } = compileUnsafe(
			workloadGaugeTimeseriesQuery({
				kind: "deployment",
				workloadName: "checkout",
				metricName: "k8s.pod.cpu_limit_utilization",
			}),
			baseParams,
		)
		expect(sql).not.toContain("k8s.pod.name")
		expect(sql).toContain("toStartOfInterval")
	})
})

describe("pod facet exclusions", () => {
	it("emits NOT IN for every excluded dimension", () => {
		// Ten dimensions drive off one table, so this is the test that catches a facet added to the
		// include list and forgotten in the exclude list.
		const { sql } = compileUnsafe(
			listPodsQuery({
				excludedPodNames: ["noisy-pod"],
				excludedNamespaces: ["kube-system"],
				excludedNodeNames: ["node-1"],
				excludedClusters: ["staging-cluster"],
				excludedDeployments: ["canary"],
				excludedStatefulsets: ["etcd"],
				excludedDaemonsets: ["fluentd"],
				excludedJobs: ["backfill"],
				excludedEnvironments: ["staging"],
				excludedComputeTypes: ["fargate"],
			}),
			baseParams,
		)
		for (const value of [
			"noisy-pod",
			"kube-system",
			"node-1",
			"staging-cluster",
			"canary",
			"etcd",
			"fluentd",
			"backfill",
			"staging",
			"fargate",
		]) {
			expect(sql).toContain(`NOT IN ('${value}')`)
		}
	})

	it("combines with the inclusion on the same dimension", () => {
		const { sql } = compileUnsafe(
			listPodsQuery({ namespaces: ["default", "web"], excludedNamespaces: ["kube-system"] }),
			baseParams,
		)
		expect(sql).toContain("IN ('default', 'web')")
		expect(sql).toContain("NOT IN ('kube-system')")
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

	for (const [name, sql] of queries) {
		it(`${name} wraps every avgIf/maxIf in ifNotFinite`, () => {
			const unguarded = Arr.fromIterable(Str.matchAll(/(?:^|[^(])\b(avgIf|maxIf)\(/g)(sql))
			expect(unguarded, `unguarded conditional aggregate in ${name}`).toEqual([])
			expect(sql).toMatch(/ifNotFinite\((?:avgIf|maxIf)\(/)
		})
	}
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

	it("pins one probe metric per branch rather than the surface's full set", () => {
		expect(sql).not.toContain("MetricName IN")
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

	it.effect("listHostsQuery decodes lastSeen", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(listHostsQuery(), baseParams)
			const [row] = yield* compiled.decodeRows([
				{
					hostName: "h",
					osType: "linux",
					hostArch: "amd64",
					cloudProvider: "",
					lastSeen: "2024-01-01 10:00:00.123456789",
					cpuPct: 0.5,
					memoryPct: 0.5,
					diskPct: 0.5,
					load15: 1,
					cpuCores: 8,
					memoryUsedBytes: 4 * 1024 ** 3,
					memoryTotalBytes: 8 * 1024 ** 3,
					diskUsedBytes: 50 * 1024 ** 3,
					diskTotalBytes: 100 * 1024 ** 3,
				},
			])
			assert.isDefined(row)
			expect(DateTime.formatIso(row.lastSeen)).toBe("2024-01-01T10:00:00.123Z")
			// The figures ride through the derived row schema beside the percents.
			expect(row.cpuCores).toBe(8)
			expect(row.memoryTotalBytes).toBe(8 * 1024 ** 3)
			expect(row.diskUsedBytes).toBe(50 * 1024 ** 3)
			expect(row.diskTotalBytes).toBe(100 * 1024 ** 3)
		}),
	)

	it.effect("hostGaugeTimeseriesQuery decodes bucket", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(
				hostGaugeTimeseriesQuery({ hostName: "h", metricName: "m" }),
				baseParams,
			)
			const [row] = yield* compiled.decodeRows([
				{ bucket: "2024-01-01 10:00:00.000000000", attributeValue: "", avgValue: 1 },
			])
			assert.isDefined(row)
			expect(DateTime.toEpochMillis(row.bucket)).toBe(Date.UTC(2024, 0, 1, 10))
		}),
	)
})

// Whole hours come from the rollup and the partial hours at each end from raw points; a cluster without
// the rollup reads raw points only. Pinned per builder: a parity check would pass if both read raw.
describe("infra rollup routing", () => {
	const builders = {
		listHostsQuery: (tier) => compileUnsafe(listHostsQuery({ tier }), baseParams).sql,
		hostDetailSummaryQuery: (tier) =>
			compileUnsafe(hostDetailSummaryQuery({ hostName: "h1", tier }), baseParams).sql,
		listPodsQuery: (tier) => compileUnsafe(listPodsQuery({ tier }), baseParams).sql,
		listPodsSummaryQuery: (tier) => compileUnsafe(listPodsSummaryQuery({ tier }), baseParams).sql,
		podDetailSummaryQuery: (tier) =>
			compileUnsafe(podDetailSummaryQuery({ podName: "p1", tier }), baseParams).sql,
		listWorkloadsQuery: (tier) =>
			compileUnsafe(listWorkloadsQuery({ kind: "deployment", tier }), baseParams).sql,
		workloadDetailSummaryQuery: (tier) =>
			compileUnsafe(
				workloadDetailSummaryQuery({ kind: "deployment", workloadName: "w1", tier }),
				baseParams,
			).sql,
	} satisfies Readonly<Record<string, (tier?: "raw") => string>>
	for (const [name, build] of Rec.toEntries(builders)) {
		it(`${name} reads whole hours from infra_metrics_hourly, and raw points only on the raw tier`, () => {
			const hourly = build(undefined)
			expect(hourly).toContain("FROM infra_metrics_hourly")
			expect(hourly).toContain("TimeUnix < if(")
			const raw = build("raw")
			expect(raw).not.toContain("infra_metrics_hourly")
			expect(raw).not.toContain("TimeUnix < if(")
		})
	}
})
