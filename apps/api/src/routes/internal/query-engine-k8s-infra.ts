import {
	ContainerDetailSummaryResponse,
	ContainerFacetsResponse,
	ContainerInfraTimeseriesResponse,
	ContainersSummaryResponse,
	CurrentTenant,
	HostDetailSummaryResponse,
	HostInfraTimeseriesResponse,
	InfraPresenceResponse,
	InfraSurfaceLiteral,
	ListContainersResponse,
	ListHostsResponse,
	ListNodesResponse,
	ListPodsResponse,
	ListWorkloadsResponse,
	NodeDetailSummaryResponse,
	NodeFacetsResponse,
	NodeInfraTimeseriesResponse,
	PodDetailSummaryResponse,
	PodFacetsResponse,
	PodInfraTimeseriesResponse,
	PodRestartsResponse,
	PodsSummaryResponse,
	WorkloadDetailSummaryResponse,
	WorkloadFacetsResponse,
	WorkloadInfraTimeseriesResponse,
	type ContainerDetailSummaryRequest,
	type ContainerFacetsRequest,
	type ContainerInfraTimeseriesRequest,
	type ContainersSummaryRequest,
	type HostInfraTimeseriesRequest,
	type InfraPresenceRequest,
	type ListContainersRequest,
	type ListPodsRequest,
	type ListWorkloadsRequest,
	type NodeFacetsRequest,
	type NodeInfraTimeseriesRequest,
	type PodFacetsRequest,
	type PodInfraTimeseriesRequest,
	type PodsSummaryRequest,
	type WorkloadDetailSummaryRequest,
	type WorkloadFacetsRequest,
	type WorkloadInfraTimeseriesRequest,
} from "@maple/domain/http"
import { Number as Num, DateTime, Effect, Schema, Array as Arr, Record as Rec } from "effect"
import { isMissingInfraMetricsHourly } from "@maple/backend-core/warehouse/missing-table"
import {
	containerMetricSpec,
	hostMetricSpec,
	nodeMetricSpec,
	podMetricSpec,
	workloadMetricSpec,
} from "@maple/backend-core/queries/query-helpers"
import { Queries } from "@maple/backend-core/queries/registry"
import { makeRollupFallback } from "@maple/backend-core/queries/dashboard-reads"
import type { makeQueryRunners, QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import { makeServeRows } from "./serve-rows"

const withInfraMetricsHourlyFallback = makeRollupFallback(
	isMissingInfraMetricsHourly,
	"infra_metrics_hourly is absent on this cluster; reading raw infra metric points. Apply ClickHouse schema to restore the fast path.",
)

/** A list's denominator: the count query's total, or the rows on screen when that read failed or found none. */
const countOrRowCount = (count: number | undefined, rowCount: number): number =>
	count !== undefined && count > 0 ? count : rowCount

export const makeK8sInfraHandlers = ({
	warehouse,
	runQuery,
	runQueryFirst,
}: {
	readonly warehouse: QueryRunnerDeps["warehouse"]
	readonly runQuery: ReturnType<typeof makeQueryRunners>["runQuery"]
	readonly runQueryFirst: ReturnType<typeof makeQueryRunners>["runQueryFirst"]
}) => {
	const serve = makeServeRows(runQuery, runQueryFirst)

	return {
		infraPresence: ({ payload }: { readonly payload: InfraPresenceRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.infraPresence, tenant, payload)
				// The union emits at most one row per surface, and only for
				// surfaces that reported — the row set IS the answer.
				return new InfraPresenceResponse({
					surfaces: Arr.flatMap(rows, (row) =>
						Schema.is(InfraSurfaceLiteral)(row.surface) ? [row.surface] : [],
					),
				})
			}),
		listHosts: serve.fallbackRows(
			withInfraMetricsHourlyFallback,
			Queries.listHosts,
			Queries.listHostsRaw,
			ListHostsResponse,
		),
		hostDetailSummary: serve.fallbackFirst(
			withInfraMetricsHourlyFallback,
			Queries.hostDetailSummary,
			Queries.hostDetailSummaryRaw,
			HostDetailSummaryResponse,
		),
		hostInfraTimeseries: ({ payload }: { readonly payload: HostInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context

				const spec = hostMetricSpec(payload.metric)

				if (spec.family === "network") {
					const rows = yield* runQuery(Queries.hostInfraNetworkTimeseries, tenant, payload)
					return new HostInfraTimeseriesResponse({
						data: Arr.map(rows, (row) => ({
							bucket: DateTime.formatIso(row.bucket),
							attributeValue: row.attributeValue,
							value: row.rateValue,
						})),
						groupByAttributeKey: spec.groupByAttributeKey,
						unit: spec.unit,
					})
				}

				const [rows, totals] = yield* Effect.all(
					[
						runQuery(Queries.hostInfraGaugeTimeseries, tenant, payload),
						spec.family === "filesystem"
							? runQuery(Queries.hostInfraFilesystemTotals, tenant, payload)
							: Effect.succeed([]),
					],
					{ concurrency: 2 },
				)
				return new HostInfraTimeseriesResponse({
					data: Arr.map(rows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						attributeValue: row.attributeValue,
						value: row.avgValue ?? 0,
					})),
					groupByAttributeKey: spec.groupByAttributeKey,
					unit: spec.unit,
					...(spec.family === "filesystem"
						? {
								totals: Rec.fromEntries(
									Arr.flatMap(totals, (row) =>
										row.totalBytes > 0 ? [[row.mountpoint, row.totalBytes] as const] : [],
									),
								),
							}
						: undefined),
				})
			}),
		listPods: ({ payload }: { readonly payload: ListPodsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [rows, countRow] = yield* Effect.all(
					[
						withInfraMetricsHourlyFallback(
							(t, p: typeof payload) => runQuery(Queries.listPods, t, p),
							(t, p: typeof payload) => runQuery(Queries.listPodsRaw, t, p),
							tenant,
							payload,
						),
						withInfraMetricsHourlyFallback(
							(t, p: typeof payload) => runQueryFirst(Queries.listPodsCount, t, p),
							(t, p: typeof payload) => runQueryFirst(Queries.listPodsCountRaw, t, p),
							tenant,
							payload,
						),
					],
					{ concurrency: 2 },
				)
				return new ListPodsResponse({
					data: Arr.map(rows, (row) => ({
						podName: row.podName,
						namespace: row.namespace,
						nodeName: row.nodeName,
						clusterName: row.clusterName,
						environment: row.environment,
						deploymentName: row.deploymentName,
						statefulsetName: row.statefulsetName,
						daemonsetName: row.daemonsetName,
						jobName: row.jobName,
						qosClass: row.qosClass,
						podUid: row.podUid,
						computeType: row.computeType,
						lastSeen: DateTime.formatIso(row.lastSeen),
						cpuUsage: row.cpuUsage,
						cpuLimitPct: row.cpuLimitPct,
						memoryLimitPct: row.memoryLimitPct,
						cpuRequestPct: row.cpuRequestPct,
						memoryRequestPct: row.memoryRequestPct,
						cpuUsagePeak: row.cpuUsagePeak,
						cpuLimitPctPeak: row.cpuLimitPctPeak,
						memoryLimitPctPeak: row.memoryLimitPctPeak,
						saturation: row.saturation,
						memoryBytesPeak: row.memoryBytesPeak,
						memoryLimitBytes: row.memoryLimitBytes,
						cpuLimitCores: row.cpuLimitCores,
					})),
					// The denominator has to match the predicate the list ran, or a scoped
					// view reads "Top 17 of 541". The scope counts are already computed
					// within the requested lifecycle, so only the unscoped case has to
					// pick which lifecycle total it wants.
					totalCount: countOrRowCount(
						payload.scope === "saturated"
							? countRow?.saturatedPods
							: payload.scope === "elevated"
								? countRow?.elevatedPods
								: payload.scope === "unbounded"
									? countRow?.unboundedPods
									: payload.lifecycle === "ended"
										? countRow?.endedPods
										: payload.lifecycle === "all"
											? Num.sum(countRow?.livePods ?? 0, countRow?.endedPods ?? 0)
											: countRow?.livePods,
						// A failed count must not render as "0 of 0" under a list with rows.
						rows.length,
					),
				})
			}),
		podsSummary: ({ payload }: { readonly payload: PodsSummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const row = yield* withInfraMetricsHourlyFallback(
					(t, p: typeof payload) => runQueryFirst(Queries.podsSummary, t, p),
					(t, p: typeof payload) => runQueryFirst(Queries.podsSummaryRaw, t, p),
					tenant,
					payload,
				)
				return new PodsSummaryResponse({
					livePods: row?.livePods ?? 0,
					endedPods: row?.endedPods ?? 0,
					saturatedPods: row?.saturatedPods ?? 0,
					elevatedPods: row?.elevatedPods ?? 0,
					unboundedPods: row?.unboundedPods ?? 0,
				})
			}),
		podDetailSummary: serve.fallbackFirst(
			withInfraMetricsHourlyFallback,
			Queries.podDetailSummary,
			Queries.podDetailSummaryRaw,
			PodDetailSummaryResponse,
		),
		podRestarts: serve.rows(Queries.podRestarts, PodRestartsResponse),
		podInfraTimeseries: ({ payload }: { readonly payload: PodInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const spec = podMetricSpec(payload.metric)
				const rows = yield* runQuery(Queries.podInfraTimeseries, tenant, payload)
				return new PodInfraTimeseriesResponse({
					data: Arr.map(rows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						attributeValue: row.attributeValue,
						value: row.avgValue ?? 0,
					})),
					unit: spec.unit,
				})
			}),
		listContainers: ({ payload }: { readonly payload: ListContainersRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [rows, countRow] = yield* Effect.all(
					[
						runQuery(Queries.listContainers, tenant, payload),
						runQueryFirst(Queries.listContainersCount, tenant, payload),
					],
					{ concurrency: 2 },
				)
				return new ListContainersResponse({
					data: Arr.map(rows, (row) => ({
						containerName: row.containerName,
						hostName: row.hostName,
						containerId: row.containerId,
						imageName: row.imageName,
						composeProject: row.composeProject,
						composeService: row.composeService,
						runtime: row.runtime,
						environment: row.environment,
						lastSeen: DateTime.formatIso(row.lastSeen),
						cpuPct: row.cpuPct,
						memoryPct: row.memoryPct,
						cpuPctPeak: row.cpuPctPeak,
						memoryPctPeak: row.memoryPctPeak,
						cpuLimitCores: row.cpuLimitCores,
						uptimeSeconds: row.uptimeSeconds,
						saturation: row.saturation,
						memoryBytesPeak: row.memoryBytesPeak,
						memoryLimitBytes: row.memoryLimitBytes,
					})),
					// The denominator has to match the predicate the list ran (see listPods).
					totalCount: countOrRowCount(
						payload.scope === "saturated"
							? countRow?.saturatedContainers
							: payload.scope === "elevated"
								? countRow?.elevatedContainers
								: payload.scope === "stale"
									? countRow?.staleContainers
									: countRow?.totalContainers,
						// A failed count must not render as "0 of 0" under a list with rows.
						rows.length,
					),
				})
			}),
		containersSummary: ({ payload }: { readonly payload: ContainersSummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const row = yield* runQueryFirst(Queries.containersSummary, tenant, payload)
				return new ContainersSummaryResponse({
					totalContainers: row?.totalContainers ?? 0,
					saturatedContainers: row?.saturatedContainers ?? 0,
					elevatedContainers: row?.elevatedContainers ?? 0,
					staleContainers: row?.staleContainers ?? 0,
				})
			}),
		containerDetailSummary: ({ payload }: { readonly payload: ContainerDetailSummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				// Gauge identity/summary and metrics_sum counters are separate scans;
				// merge them into the one detail shape the page renders.
				const [row, counters] = yield* Effect.all(
					[
						runQueryFirst(Queries.containerDetailSummary, tenant, payload),
						runQueryFirst(Queries.containerCountersSummary, tenant, payload),
					],
					{ concurrency: 2 },
				)
				return new ContainerDetailSummaryResponse({
					data: row
						? {
								containerName: row.containerName,
								hostName: row.hostName,
								containerId: row.containerId,
								imageName: row.imageName,
								composeProject: row.composeProject,
								composeService: row.composeService,
								runtime: row.runtime,
								sourceId: row.sourceId,
								firstSeen: DateTime.formatIso(row.firstSeen),
								lastSeen: DateTime.formatIso(row.lastSeen),
								cpuPct: row.cpuPct,
								memoryPct: row.memoryPct,
								cpuLimitCores: row.cpuLimitCores,
								uptimeSeconds: row.uptimeSeconds,
								memoryBytesAvg: counters?.memoryBytesAvg ?? 0,
								memoryLimitBytes: counters?.memoryLimitBytes ?? 0,
								restartsDelta: counters?.restartsDelta ?? 0,
								pidsAvg: counters?.pidsAvg ?? 0,
							}
						: null,
				})
			}),
		containerInfraTimeseries: ({ payload }: { readonly payload: ContainerInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const spec = containerMetricSpec(payload.metric)

				if (spec.isSum) {
					const rows = yield* runQuery(Queries.containerInfraSumTimeseries, tenant, payload)
					return new ContainerInfraTimeseriesResponse({
						data: Arr.map(rows, (row) => ({
							bucket: DateTime.formatIso(row.bucket),
							attributeValue: row.attributeValue,
							value: row.sumValue ?? 0,
						})),
						unit: spec.unit,
					})
				}

				const rows = yield* runQuery(Queries.containerInfraGaugeTimeseries, tenant, payload)
				return new ContainerInfraTimeseriesResponse({
					data: Arr.map(rows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						attributeValue: row.attributeValue,
						value: row.avgValue ?? 0,
					})),
					unit: spec.unit,
				})
			}),
		containerFacets: ({ payload }: { readonly payload: ContainerFacetsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.containerFacets, tenant, payload)
				const buckets = {
					containers: [] as Array<{ name: string; count: number }>,
					hosts: [] as Array<{ name: string; count: number }>,
					images: [] as Array<{ name: string; count: number }>,
					composeProjects: [] as Array<{ name: string; count: number }>,
					composeServices: [] as Array<{ name: string; count: number }>,
					environments: [] as Array<{ name: string; count: number }>,
				}
				for (const row of rows) {
					const entry = { name: row.name, count: row.count }
					switch (row.facetType) {
						case "container":
							buckets.containers.push(entry)
							break
						case "host":
							buckets.hosts.push(entry)
							break
						case "image":
							buckets.images.push(entry)
							break
						case "composeProject":
							buckets.composeProjects.push(entry)
							break
						case "composeService":
							buckets.composeServices.push(entry)
							break
						case "environment":
							buckets.environments.push(entry)
							break
					}
				}
				return new ContainerFacetsResponse({ data: buckets })
			}),
		listNodes: serve.rows(Queries.listNodes, ListNodesResponse),
		nodeDetailSummary: serve.first(Queries.nodeDetailSummary, NodeDetailSummaryResponse),
		nodeInfraTimeseries: ({ payload }: { readonly payload: NodeInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const spec = nodeMetricSpec(payload.metric)
				const rows = yield* runQuery(Queries.nodeInfraTimeseries, tenant, payload)
				return new NodeInfraTimeseriesResponse({
					data: Arr.map(rows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						attributeValue: row.attributeValue,
						value: row.avgValue ?? 0,
					})),
					unit: spec.unit,
				})
			}),
		listWorkloads: ({ payload }: { readonly payload: ListWorkloadsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* withInfraMetricsHourlyFallback(
					(t, p: typeof payload) => runQuery(Queries.listWorkloads, t, p),
					(t, p: typeof payload) => runQuery(Queries.listWorkloadsRaw, t, p),
					tenant,
					payload,
				)
				return new ListWorkloadsResponse({
					data: Arr.map(rows, (row) => ({
						workloadName: row.workloadName,
						namespace: row.namespace,
						clusterName: row.clusterName,
						environment: row.environment,
						podCount: row.podCount,
						lastSeen: DateTime.formatIso(row.lastSeen),
						desiredReplicas: row.replicaSamples > 0 ? row.desiredReplicas : null,
						readyReplicas: row.replicaSamples > 0 ? row.readyReplicas : null,
						failedPods: row.failedPods,
						restarts: row.restarts,
						lastTerminatedReason: row.lastTerminatedReason,
						peakCpuLimitPct: row.peakCpuLimitPct,
						peakMemoryLimitPct: row.peakMemoryLimitPct,
						cpuUsage: row.cpuUsage,
						cpuLimitCores: row.cpuLimitCores,
						memoryLimitBytes: row.memoryLimitBytes,
					})),
				})
			}),
		workloadDetailSummary: ({ payload }: { readonly payload: WorkloadDetailSummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const row = yield* withInfraMetricsHourlyFallback(
					(t, p: typeof payload) => runQueryFirst(Queries.workloadDetailSummary, t, p),
					(t, p: typeof payload) => runQueryFirst(Queries.workloadDetailSummaryRaw, t, p),
					tenant,
					payload,
				)
				return new WorkloadDetailSummaryResponse({
					data: row
						? {
								workloadName: row.workloadName,
								kind: payload.kind,
								namespace: row.namespace,
								podCount: row.podCount,
								sourceId: row.sourceId,
								firstSeen: DateTime.formatIso(row.firstSeen),
								lastSeen: DateTime.formatIso(row.lastSeen),
								avgCpuLimitPct: row.avgCpuLimitPct,
								avgMemoryLimitPct: row.avgMemoryLimitPct,
								avgCpuUsage: row.avgCpuUsage,
								avgMemoryUsage: row.avgMemoryUsage,
								cpuLimitCores: row.cpuLimitCores,
								memoryLimitBytes: row.memoryLimitBytes,
							}
						: null,
				})
			}),
		workloadInfraTimeseries: ({ payload }: { readonly payload: WorkloadInfraTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const spec = workloadMetricSpec(payload.metric)
				const rows = yield* runQuery(Queries.workloadInfraTimeseries, tenant, payload)
				return new WorkloadInfraTimeseriesResponse({
					data: Arr.map(rows, (row) => ({
						bucket: DateTime.formatIso(row.bucket),
						attributeValue: row.attributeValue,
						value: row.avgValue ?? 0,
					})),
					unit: spec.unit,
				})
			}),
		podFacets: ({ payload }: { readonly payload: PodFacetsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.podFacets, tenant, payload)
				const buckets = {
					pods: [] as Array<{ name: string; count: number }>,
					namespaces: [] as Array<{ name: string; count: number }>,
					nodes: [] as Array<{ name: string; count: number }>,
					clusters: [] as Array<{ name: string; count: number }>,
					deployments: [] as Array<{ name: string; count: number }>,
					statefulsets: [] as Array<{ name: string; count: number }>,
					daemonsets: [] as Array<{ name: string; count: number }>,
					jobs: [] as Array<{ name: string; count: number }>,
					environments: [] as Array<{ name: string; count: number }>,
					computeTypes: [] as Array<{ name: string; count: number }>,
				}
				for (const row of rows) {
					const entry = { name: row.name, count: row.count }
					switch (row.facetType) {
						case "pod":
							buckets.pods.push(entry)
							break
						case "namespace":
							buckets.namespaces.push(entry)
							break
						case "node":
							buckets.nodes.push(entry)
							break
						case "cluster":
							buckets.clusters.push(entry)
							break
						case "deployment":
							buckets.deployments.push(entry)
							break
						case "statefulset":
							buckets.statefulsets.push(entry)
							break
						case "daemonset":
							buckets.daemonsets.push(entry)
							break
						case "job":
							buckets.jobs.push(entry)
							break
						case "environment":
							buckets.environments.push(entry)
							break
						case "computeType":
							buckets.computeTypes.push(entry)
							break
					}
				}
				return new PodFacetsResponse({ data: buckets })
			}),
		nodeFacets: ({ payload }: { readonly payload: NodeFacetsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.nodeFacets, tenant, payload)
				const buckets = {
					nodes: [] as Array<{ name: string; count: number }>,
					clusters: [] as Array<{ name: string; count: number }>,
					environments: [] as Array<{ name: string; count: number }>,
				}
				for (const row of rows) {
					const entry = { name: row.name, count: row.count }
					switch (row.facetType) {
						case "node":
							buckets.nodes.push(entry)
							break
						case "cluster":
							buckets.clusters.push(entry)
							break
						case "environment":
							buckets.environments.push(entry)
							break
					}
				}
				return new NodeFacetsResponse({ data: buckets })
			}),
		workloadFacets: ({ payload }: { readonly payload: WorkloadFacetsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.workloadFacets, tenant, payload)
				const buckets = {
					workloads: [] as Array<{ name: string; count: number }>,
					namespaces: [] as Array<{ name: string; count: number }>,
					clusters: [] as Array<{ name: string; count: number }>,
					environments: [] as Array<{ name: string; count: number }>,
					computeTypes: [] as Array<{ name: string; count: number }>,
				}
				for (const row of rows) {
					const entry = { name: row.name, count: row.count }
					switch (row.facetType) {
						case "workload":
							buckets.workloads.push(entry)
							break
						case "namespace":
							buckets.namespaces.push(entry)
							break
						case "cluster":
							buckets.clusters.push(entry)
							break
						case "environment":
							buckets.environments.push(entry)
							break
						case "computeType":
							buckets.computeTypes.push(entry)
							break
					}
				}
				return new WorkloadFacetsResponse({ data: buckets })
			}),
	}
}
