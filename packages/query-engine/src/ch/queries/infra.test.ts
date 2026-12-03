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
		expect(sql).toContain("Attributes['state'] = 'idle'")
		expect(sql).not.toContain("Attributes['state'] != 'idle'")
		expect(sql).toMatch(/greatest\(1 - ifNotFinite\(avgIf\(/)
	})

	// The receiver sends usage bytes by default; utilization is opt-in.
	it("reads disk from usage bytes split by either state key, and from utilization", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		expect(sql).toContain("MetricName = 'system.filesystem.usage'")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.Attributes['system.filesystem.state'], ''), metrics_sum.Attributes['state']) IN ('used', 'free')",
		)
		expect(sql).toContain("MetricName = 'system.filesystem.utilization'")
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['system.filesystem.state'], ''), metrics_gauge.Attributes['state']) IN ('used', '')",
		)
		expect(Arr.fromIterable(Str.matchAll(/NOT IN \('squashfs'/g)(sql))).toHaveLength(2)
	})

	it("scopes every branch to the org and the host search", () => {
		const { sql } = compileUnsafe(listHostsQuery({ search: "web" }), baseParams)
		// The hosts page, each disk branch with the page subquery it reads its hosts from, and the
		// two branches of the absolute figures (which read every host, so they embed no page).
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(7)
		expect(
			Arr.fromIterable(Str.matchAll(/positionCaseInsensitive\([^)]*'host\.name'\], 'web'\) > 0/g)(sql)),
		).toHaveLength(3)
	})

	// The receiver emits cores and memory bytes as sums; a Prometheus-shaped shipper as gauges, and it
	// sends no memory total: `used` is a share of one, so the total is used bytes ÷ the used share,
	// both from one scrape (window averages of each could pair a scrape's bytes with another's share).
	it("reads cores and used memory bytes from both metric tables and derives the total within each scrape", () => {
		const { sql } = compileUnsafe(listHostsQuery({}), baseParams)
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(
				`${table}.MetricName IN ('system.cpu.logical.count', 'system.memory.usage', 'system.memory.utilization')`,
			)
		}
		expect(sql).toContain(
			"maxIf(metrics_sum.Value, (metrics_sum.MetricName = 'system.memory.utilization' AND metrics_sum.Attributes['state'] = 'used'))",
		)
		expect(sql).toContain("GROUP BY hostName, sampleTime")
		// The total only while every scrape gave the same one; the used figure only while every scrape
		// carried both the bytes and the share, so it averages the scrapes the percent does.
		expect(sql).toContain(
			"maxIf(host_absolute.memoryUsedBytes / host_absolute.memoryUsedShare, (host_absolute.memoryUsedBytes > 0 AND host_absolute.memoryUsedShare > 0))",
		)
		expect(sql).toContain(
			"minIf(host_absolute.memoryUsedBytes / host_absolute.memoryUsedShare, (host_absolute.memoryUsedBytes > 0 AND host_absolute.memoryUsedShare > 0))",
		)
		expect(sql).toContain(
			"countIf(((host_absolute.memoryUsedBytes > 0 AND host_absolute.memoryUsedShare <= 0) OR (host_absolute.memoryUsedShare > 0 AND host_absolute.memoryUsedBytes <= 0))) = 0",
		)
		expect(sql).toContain("ifNull(ifNotFinite(absolute.memoryTotalBytes, 0), 0) AS memoryTotalBytes")
	})

	it("reads disk only for the page's hosts, one latest value per mount", () => {
		const { sql } = compileUnsafe(listHostsQuery({ limit: 10, offset: 20 }), baseParams)
		expect(
			Arr.fromIterable(Str.matchAll(/ResourceAttributes\['host\.name'\] IN \(SELECT/g)(sql)),
		).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/LIMIT 10\s+OFFSET 20/g)(sql))).toHaveLength(3)
		expect(
			Arr.fromIterable(
				Str.matchAll(/argMax\(metrics_(sum|gauge)\.Value, metrics_(sum|gauge)\.TimeUnix\)/g)(sql),
			),
		).toHaveLength(2)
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
		// A used/free pair from two scrapes, or one state alone, is no reading at all: its fraction would
		// read 100% (used alone) beside complete mounts.
		expect(sql).toContain(
			"HAVING (min(latest_usage.sampleTime) = max(latest_usage.sampleTime) AND count() = 2)",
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
			"if((ifNotFinite(maxIf(scrapes.totalBytes, scrapes.stateCount = 2), 0) = ifNotFinite(minIf(scrapes.totalBytes, scrapes.stateCount = 2), 0) AND countIf(scrapes.stateCount = 0) = 0), ifNotFinite(maxIf(scrapes.totalBytes, scrapes.stateCount = 2), 0), 0) AS totalBytes",
		)
		// Utilization points (a percent with no size) leave the mount without a figure.
		expect(sql).toContain("metrics_gauge.MetricName = 'system.filesystem.utilization'")
	})
})

describe("hostDetailSummaryQuery", () => {
	// One host's page reads one host: the host row, both disk branches and both absolute-figure branches.
	it("scopes every branch, the absolute figures included, to the host", () => {
		const { sql } = compileUnsafe(hostDetailSummaryQuery({ hostName: "h1" }), baseParams)
		expect(
			Arr.fromIterable(Str.matchAll(/ResourceAttributes\['host\.name'\] = 'h1'/g)(sql)),
		).toHaveLength(5)
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(
				`${table}.MetricName IN ('system.cpu.logical.count', 'system.memory.usage', 'system.memory.utilization')\n          AND ${table}.ResourceAttributes['host.name'] = 'h1'`,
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
})

describe("hostNetworkTimeseriesQuery", () => {
	const { sql } = compileUnsafe(hostNetworkTimeseriesQuery({ hostName: "h" }), baseParams)

	it("reads at least ten minutes before the range so the first bucket has a previous sample", () => {
		expect(sql).toContain(
			"metrics_sum.TimeUnix >= '2024-01-01 00:00:00' - INTERVAL greatest(60, 600) SECOND",
		)
		expect(sql).toContain("deltas.TimeUnix >= '2024-01-01 00:00:00'")
	})

	it("leaves out loopback", () => {
		expect(sql).toContain("metrics_sum.Attributes['device']) NOT IN ('lo', 'lo0')")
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
			"greatest(ifNotFinite(maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.pod.cpu_limit_utilization'), 0), ifNotFinite(maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.pod.memory_limit_utilization'), 0)) AS saturation",
		)
		expect(sql).toContain("ORDER BY saturation DESC, cpuUsagePeak DESC, podName ASC")
		expect(sql).not.toContain("ORDER BY lastSeen")
	})

	// The kubelet sends the limit share, not the limit: the limit is usage ÷ share within one sample
	// (one pod by UID, one scrape), given only when every sample agrees and none has usage without the
	// share, so no row pairs two samples' values.
	it("derives each limit from usage ÷ share within a sample, only while every sample agrees", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).toContain("GROUP BY key, samplePod, sampleTime")
		for (const [usage, share, alias] of [
			["memoryUsage", "memoryLimitShare", "memoryLimitBytes"],
			["cpuUsage", "cpuLimitShare", "cpuLimitCores"],
		] as const) {
			const ratio = `pod_samples.${usage} / pod_samples.${share}, (pod_samples.${usage} > 0 AND pod_samples.${share} > 0)`
			expect(sql).toContain(
				`if(((ifNotFinite(maxIf(${ratio}), 0) > 0 AND ifNotFinite(maxIf(${ratio}), 0) <= ifNotFinite(minIf(${ratio}), 0) * 1.000000001) AND countIf((pod_samples.${usage} > 0 AND pod_samples.${share} <= 0)) = 0), ifNotFinite(maxIf(${ratio}), 0), 0) AS ${alias}`,
			)
			expect(sql).toContain(`ifNull(ifNotFinite(limits.${alias}, 0), 0) AS ${alias}`)
		}
		expect(sql).toContain("ON pods.podName = limits.key")
		expect(sql).toContain(
			"if(metrics_gauge.ResourceAttributes['k8s.pod.uid'] != '', metrics_gauge.ResourceAttributes['k8s.pod.uid'], concat(metrics_gauge.ResourceAttributes['k8s.namespace.name'], '/', metrics_gauge.ResourceAttributes['k8s.pod.name'])) AS samplePod",
		)
		expect(sql).toContain(
			"MetricName IN ('k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage')",
		)
	})

	it("selects peaks alongside averages so a row can show avg → peak", () => {
		const { sql } = compileUnsafe(listPodsQuery({}), baseParams)
		expect(sql).toContain(
			"ifNull(ifNotFinite(avgIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.pod.cpu.usage'), 0), 0) AS cpuUsage",
		)
		expect(sql).toContain(
			"ifNotFinite(maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.pod.cpu.usage'), 0) AS cpuUsagePeak",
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
			"MetricName IN ('k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage')",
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
			"greatest(argMax(metrics_gauge.Value, metrics_gauge.TimeUnix) - argMin(metrics_gauge.Value, metrics_gauge.TimeUnix), 0)",
		)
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
			"MetricName IN ('k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory')",
		)
		expect(sql).toContain(
			"ifNotFinite(maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.node.allocatable_cpu'), 0) AS cpuAllocatable",
		)
		expect(sql).toContain(
			"ifNotFinite(maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'k8s.node.allocatable_memory'), 0) AS memoryAllocatable",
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
			"anyIf(metrics_gauge.ResourceAttributes['k8s.kubelet.version'], metrics_gauge.ResourceAttributes['k8s.kubelet.version'] != '') AS kubeletVersion",
		)
	})

	it("drops nodes that only k8s_cluster reports", () => {
		const { sql } = compileUnsafe(listNodesQuery({}), baseParams)
		expect(sql).toContain("HAVING countIf(metrics_gauge.MetricName = 'k8s.node.cpu.usage') > 0")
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
	it("scans only k8s.node.cpu.usage, not k8s.node.uptime", () => {
		const { sql } = compileUnionUnsafe(nodeFacetsQuery({}), baseParams)
		expect(sql).not.toContain("k8s.node.uptime")
	})
})

describe("nodeGaugeTimeseriesQuery", () => {
	it("divides usage by allocatable per bucket when given a capacity metric", () => {
		const { sql } = compileUnsafe(
			nodeGaugeTimeseriesQuery({
				nodeName: "node-7",
				metricName: "k8s.node.memory.working_set",
				capacityMetricName: "k8s.node.allocatable_memory",
			}),
			baseParams,
		)
		expect(sql).toContain("MetricName IN ('k8s.node.memory.working_set', 'k8s.node.allocatable_memory')")
		expect(sql).toMatch(
			/working_set'\), 0\), 0\) \/ ifNotFinite\(maxIf\([^)]*'k8s\.node\.allocatable_memory'\), 0\), 0\), 0\) AS avgValue/,
		)
	})
})

describe("listWorkloadsQuery", () => {
	it("keeps same-named workloads in different namespaces/clusters apart", () => {
		const { sql } = compileUnsafe(listWorkloadsQuery({ kind: "deployment" }), baseParams)
		expect(sql).toMatch(/GROUP BY workloadName, namespace, clusterName/)
		expect(sql).not.toContain("any(metrics_gauge.ResourceAttributes['k8s.namespace.name'])")
	})

	// The limit a peak reads against is one every pod agrees on, keyed like the row itself, so two
	// same-named workloads in different namespaces never pool their pods' limits.
	it("joins the pods' shared limit on the row's own identity", () => {
		const { sql } = compileUnsafe(listWorkloadsQuery({ kind: "deployment" }), baseParams)
		expect(sql).toContain(
			"concat(metrics_gauge.ResourceAttributes['k8s.deployment.name'], '/', metrics_gauge.ResourceAttributes['k8s.namespace.name'], '/', metrics_gauge.ResourceAttributes['k8s.cluster.name']) AS key",
		)
		expect(sql).toContain(
			"ON concat(workloads.workloadName, '/', workloads.namespace, '/', workloads.clusterName) = limits.key",
		)
		expect(sql).toContain("ifNull(ifNotFinite(limits.memoryLimitBytes, 0), 0) AS memoryLimitBytes")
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
			compile(podGaugeTimeseriesQuery({ podName: "p", metricName: "m" }), baseParams),
		listNodesQuery: () => compile(listNodesQuery(), baseParams),
		nodeDetailSummaryQuery: () => compile(nodeDetailSummaryQuery({ nodeName: "n" }), baseParams),
		nodeGaugeTimeseriesQuery: () =>
			compile(nodeGaugeTimeseriesQuery({ nodeName: "n", metricName: "m" }), baseParams),
		listWorkloadsQuery: () => compile(listWorkloadsQuery({ kind: "deployment" }), baseParams),
		workloadDetailSummaryQuery: () =>
			compile(workloadDetailSummaryQuery({ kind: "deployment", workloadName: "w" }), baseParams),
		workloadGaugeTimeseriesQuery: () =>
			compile(
				workloadGaugeTimeseriesQuery({ kind: "deployment", workloadName: "w", metricName: "m" }),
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
