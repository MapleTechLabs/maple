/**
 * The Kubernetes pages' reads (nodes, pods, workloads, services). Each carries `InfraTag`, so Try
 * again and Reload (`RefreshInfra`) refetch them with the other infra reads.
 */
import {
	ListNodesResponse,
	ListPodsResponse,
	NodeDetailSummaryResponse,
	NodeFacetsResponse,
	PodDetailSummaryResponse,
	PodFacetsResponse,
	PodRestartsResponse,
	PodsSummaryResponse,
	ListWorkloadsResponse,
	WorkloadFacetsResponse,
	WorkloadDetailSummaryResponse,
} from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getNodeFacets,
	listNodes,
	listPods,
	nodeDetailSummary,
	nodeInfraTimeseries,
	getPodFacets,
	podDetailSummary,
	podInfraTimeseries,
	podRestarts,
	podsSummary,
	getWorkloadFacets,
	listWorkloads,
	workloadDetailSummary,
	workloadInfraTimeseries,
} from "@maple/web-data/warehouse/infra"
import { getServiceDetailOverview } from "@maple/web-data/warehouse/custom-charts"
import { getServiceWorkloads } from "@maple/web-data/warehouse/service-infra"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { SeriesData } from "../kit/series"
import { Array as Arr, Effect, Order, Schema } from "effect"
import { InfraTag } from "./infra"
import { StringList, warehouseRead, WindowFields } from "./warehouse"

// --- nodes --------------------------------------------------------------------------------------

/** The list query returns the most recently seen N nodes; the toolbar says so at the cap. */
export const NODE_LIST_LIMIT = 200

export const NodeRows = ListNodesResponse.fields.data
export type NodeRow = ListNodesResponse["data"][number]

/** The nodes table's read alone: its failure card's Try again refetches only it. */
export const NodesTag = Query.Tag("infra/nodes")

export class RetryInfraNodes extends Command.Service<RetryInfraNodes>()("infra/RetryNodes", {
	invalidates: () => [NodesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ListInfraNodes extends Query.Service<ListInfraNodes>()("maple/ListInfraNodes", {
	args: {
		...WindowFields,
		nodeNames: StringList,
		clusters: StringList,
		environments: StringList,
		limit: Schema.Number,
	},
	success: NodeRows,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, NodesTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(listNodes({ data: input }), (response) => response.data)),
	)
}

export const NodeFacets = NodeFacetsResponse.fields.data
export type NodeFacets = typeof NodeFacets.Type

/** The filter rail's options over the whole window. */
export class ListNodeFacets extends Query.Service<ListNodeFacets>()("maple/ListNodeFacets", {
	args: WindowFields,
	success: NodeFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getNodeFacets({ data: { startTime, endTime } }), (response) => response.data),
		),
	)
}

// --- pods ---------------------------------------------------------------------------------------

/** One page of pods, the server's filters, scope and sort applied. */
export const PodsPage = Schema.Struct(ListPodsResponse.fields)
export type PodsPage = typeof PodsPage.Type
export type PodRow = PodsPage["data"][number]

/** The pod filters `listPods` takes, as a read's args. */
export const PodsArgs = {
	...WindowFields,
	search: Schema.optional(Schema.String),
	podNames: StringList,
	namespaces: StringList,
	nodeNames: StringList,
	clusters: StringList,
	deployments: StringList,
	statefulsets: StringList,
	daemonsets: StringList,
	jobs: StringList,
	environments: StringList,
	computeTypes: StringList,
	excludedPodNames: StringList,
	excludedNamespaces: StringList,
	excludedNodeNames: StringList,
	excludedClusters: StringList,
	excludedDeployments: StringList,
	excludedStatefulsets: StringList,
	excludedDaemonsets: StringList,
	excludedJobs: StringList,
	excludedEnvironments: StringList,
	excludedComputeTypes: StringList,
	workloadKind: Schema.optional(Schema.Literals(["deployment", "statefulset", "daemonset", "job"])),
	workloadName: Schema.optional(Schema.String),
	scope: Schema.optional(Schema.Literals(["saturated", "elevated", "unbounded"])),
	lifecycle: Schema.optional(Schema.Literals(["live", "ended", "all"])),
	sortBy: Schema.optional(
		Schema.Literals(["saturation", "cpuUsage", "cpuLimitPct", "memoryLimitPct", "podName", "lastSeen"]),
	),
	sortDir: Schema.optional(Schema.Literals(["asc", "desc"])),
	limit: Schema.optional(Schema.Number),
	offset: Schema.optional(Schema.Number),
}

/** A pods table's read alone: its failure card's Try again refetches only it. */
export const PodsTag = Query.Tag("infra/pods")

export class RetryInfraPods extends Command.Service<RetryInfraPods>()("infra/RetryPods", {
	invalidates: () => [PodsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ListInfraPods extends Query.Service<ListInfraPods>()("maple/ListInfraPods", {
	args: PodsArgs,
	success: PodsPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, PodsTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(listPods({ data: input }), ({ data, totalCount }) => ({ data, totalCount })),
		),
	)
}

// --- one node -----------------------------------------------------------------------------------

const NodeScopeArgs = {
	...WindowFields,
	nodeName: Schema.String,
	clusterName: Schema.optional(Schema.String),
}

export const NodeSummary = NodeDetailSummaryResponse.fields.data
export type NodeSummary = typeof NodeSummary.Type

/** The node's summary; `null` when it sent nothing in the window. */
/** A node's summary alone: its failure card's Try again refetches only it. */
export const NodeSummaryTag = Query.Tag("infra/node-summary")

export class RetryNodeSummary extends Command.Service<RetryNodeSummary>()("infra/RetryNodeSummary", {
	invalidates: () => [NodeSummaryTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadNodeSummary extends Query.Service<ReadNodeSummary>()("maple/ReadNodeSummary", {
	args: NodeScopeArgs,
	success: NodeSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, NodeSummaryTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(nodeDetailSummary({ data: input }), (response) => response.data)),
	)
}

export const NodeMetric = Schema.Literals([
	"cpu_usage",
	"cpu_utilization",
	"memory_usage",
	"memory_utilization",
	"uptime",
])
export type NodeMetric = typeof NodeMetric.Type

/** One metric's series for the node, bucketed for the window. */
export class ReadNodeSeries extends Query.Service<ReadNodeSeries>()("maple/ReadNodeSeries", {
	args: { ...NodeScopeArgs, metric: NodeMetric, bucketSeconds: Schema.Number },
	success: SeriesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(nodeInfraTimeseries({ data: input }), (response) => ({
				rows: response.data,
				unit: response.unit,
			})),
		),
	)
}

// --- the pods list's side reads -----------------------------------------------------------------

/** `PAGE_RESTARTS_LIMIT`: a page of 50 pods with a few containers each. */
export const PAGE_RESTARTS_LIMIT = 500

export const RestartRows = PodRestartsResponse.fields.data
export type RestartRow = PodRestartsResponse["data"][number]

/** Container restarts for a set of pods (the page on screen), one row per container. */
export class ReadPodRestarts extends Query.Service<ReadPodRestarts>()("maple/ReadPodRestarts", {
	args: {
		...WindowFields,
		podNames: StringList,
		namespace: Schema.optional(Schema.String),
		limit: Schema.optional(Schema.Number),
	},
	success: RestartRows,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(podRestarts({ data: input }), (response) => response.data)),
	)
}

export const PodCounts = Schema.Struct(PodsSummaryResponse.fields)
export type PodCounts = typeof PodCounts.Type

/** The pods band's counts; scoped by cluster, environment and namespace only. */
export class ReadPodsSummary extends Query.Service<ReadPodsSummary>()("maple/ReadPodsSummary", {
	args: { ...WindowFields, clusters: StringList, environments: StringList, namespaces: StringList },
	success: PodCounts,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(podsSummary({ data: input }), (counts) => ({
				livePods: counts.livePods,
				endedPods: counts.endedPods,
				saturatedPods: counts.saturatedPods,
				elevatedPods: counts.elevatedPods,
				unboundedPods: counts.unboundedPods,
			})),
		),
	)
}

export const PodFacets = PodFacetsResponse.fields.data
export type PodFacets = typeof PodFacets.Type

/** The pods rail's options over the whole window. */
export class ListPodFacets extends Query.Service<ListPodFacets>()("maple/ListPodFacets", {
	args: WindowFields,
	success: PodFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getPodFacets({ data: { startTime, endTime } }), (response) => response.data),
		),
	)
}

// --- one pod ------------------------------------------------------------------------------------

/** A pod's summary alone: its failure card's Try again refetches only it. */
export const PodSummaryTag = Query.Tag("infra/pod-summary")

export class RetryPodSummary extends Command.Service<RetryPodSummary>()("infra/RetryPodSummary", {
	invalidates: () => [PodSummaryTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const PodScopeArgs = { ...WindowFields, podName: Schema.String, namespace: Schema.optional(Schema.String) }

export const PodSummary = PodDetailSummaryResponse.fields.data
export type PodSummary = typeof PodSummary.Type

/** The pod's summary; `null` when it sent nothing in the window. */
export class ReadPodSummary extends Query.Service<ReadPodSummary>()("maple/ReadPodSummary", {
	args: PodScopeArgs,
	success: PodSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, PodSummaryTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(podDetailSummary({ data: input }), (response) => response.data)),
	)
}

export const PodMetric = Schema.Literals([
	"cpu_usage",
	"cpu_limit",
	"cpu_request",
	"memory_limit",
	"memory_request",
])
export type PodMetric = typeof PodMetric.Type

export const POD_METRIC_LABELS = new Map<PodMetric, string>([
	["cpu_usage", "CPU usage"],
	["cpu_limit", "CPU / limit"],
	["cpu_request", "CPU / request"],
	["memory_limit", "Memory / limit"],
	["memory_request", "Memory / request"],
])

/** One metric's series for the pod, bucketed for the window. */
export class ReadPodSeries extends Query.Service<ReadPodSeries>()("maple/ReadPodSeries", {
	args: { ...PodScopeArgs, metric: PodMetric, bucketSeconds: Schema.Number },
	success: SeriesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(podInfraTimeseries({ data: input }), (response) => ({
				rows: response.data,
				unit: response.unit,
			})),
		),
	)
}

// --- workloads ----------------------------------------------------------------------------------

export const WorkloadKind = Schema.Literals(["deployment", "statefulset", "daemonset", "job"])
export type WorkloadKind = typeof WorkloadKind.Type

/** The N least healthy workloads come back; the toolbar says so at the cap. */
export const WORKLOAD_LIST_LIMIT = 200

export const WorkloadRows = ListWorkloadsResponse.fields.data
export type WorkloadRow = ListWorkloadsResponse["data"][number]

/** The workloads table's read alone: its failure card's Try again refetches only it. */
export const WorkloadsTag = Query.Tag("infra/workloads")

export class RetryInfraWorkloads extends Command.Service<RetryInfraWorkloads>()("infra/RetryWorkloads", {
	invalidates: () => [WorkloadsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ListInfraWorkloads extends Query.Service<ListInfraWorkloads>()("maple/ListInfraWorkloads", {
	args: {
		...WindowFields,
		kind: WorkloadKind,
		workloadNames: StringList,
		namespaces: StringList,
		clusters: StringList,
		environments: StringList,
		computeTypes: StringList,
		limit: Schema.Number,
	},
	success: WorkloadRows,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, WorkloadsTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(listWorkloads({ data: input }), (response) => response.data)),
	)
}

export const WorkloadFacets = WorkloadFacetsResponse.fields.data
export type WorkloadFacets = typeof WorkloadFacets.Type

/** The workloads rail's options for one kind over the whole window. */
export class ListWorkloadFacets extends Query.Service<ListWorkloadFacets>()("maple/ListWorkloadFacets", {
	args: { ...WindowFields, kind: WorkloadKind },
	success: WorkloadFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(getWorkloadFacets({ data: input }), (response) => response.data)),
	)
}

// --- one workload -------------------------------------------------------------------------------

/** A workload's summary alone: its failure card's Try again refetches only it. */
export const WorkloadSummaryTag = Query.Tag("infra/workload-summary")

export class RetryWorkloadSummary extends Command.Service<RetryWorkloadSummary>()(
	"infra/RetryWorkloadSummary",
	{
		invalidates: () => [WorkloadSummaryTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WorkloadScopeArgs = {
	...WindowFields,
	kind: WorkloadKind,
	workloadName: Schema.String,
	namespace: Schema.optional(Schema.String),
}

export const WorkloadSummary = WorkloadDetailSummaryResponse.fields.data
export type WorkloadSummary = typeof WorkloadSummary.Type

/** The workload's summary; `null` when its pods sent nothing in the window. */
export class ReadWorkloadSummary extends Query.Service<ReadWorkloadSummary>()("maple/ReadWorkloadSummary", {
	args: WorkloadScopeArgs,
	success: WorkloadSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, WorkloadSummaryTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(workloadDetailSummary({ data: input }), (response) => response.data)),
	)
}

export const WorkloadMetric = Schema.Literals(["cpu_limit", "memory_limit", "cpu_usage"])
export type WorkloadMetric = typeof WorkloadMetric.Type

/** One metric's series for the workload, per pod or aggregated, bucketed for the window. */
export class ReadWorkloadSeries extends Query.Service<ReadWorkloadSeries>()("maple/ReadWorkloadSeries", {
	args: {
		...WorkloadScopeArgs,
		metric: WorkloadMetric,
		groupByPod: Schema.Boolean,
		bucketSeconds: Schema.Number,
	},
	success: SeriesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(workloadInfraTimeseries({ data: input }), (response) => ({
				rows: response.data,
				unit: response.unit,
			})),
		),
	)
}

// --- the service lens ---------------------------------------------------------------------------

/** A service's workload as `getServiceWorkloads` reports it; kind "unknown" is unlinked. */
export const ServiceWorkload = Schema.Struct({
	serviceName: Schema.String,
	workloadKind: Schema.Literals(["deployment", "statefulset", "daemonset", "unknown"]),
	workloadName: Schema.String,
	namespace: Schema.String,
	clusterName: Schema.String,
	podCount: Schema.Number,
	avgCpuLimitUtilization: Schema.NullOr(Schema.Number),
	avgMemoryLimitUtilization: Schema.NullOr(Schema.Number),
})
export type ServiceWorkload = typeof ServiceWorkload.Type
export const ServiceWorkloads = Schema.Array(ServiceWorkload)

/**
 * The window's distinct service names, sorted. The service overview read is `globalNamespace: "top"`:
 * the pin goes into the payload (and so the key).
 */
export class ListLensServiceNames extends Query.Service<ListLensServiceNames>()(
	"maple/ListLensServiceNames",
	{
		args: { ...WindowFields, namespaces: StringList },
		success: Schema.Array(Schema.String),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, namespaces }) =>
		warehouseRead(
			Effect.map(
				getServiceOverview({
					data:
						namespaces === undefined
							? { startTime, endTime }
							: { startTime, endTime, namespaces: [...namespaces] },
				}),
				(response) =>
					Arr.sort([...new Set(Arr.map(response.data, (row) => row.serviceName))], Order.String),
			),
		),
	)
}

/** What the lens can't draw without: its failure card's Try again refetches only these. */
export const LensOverviewTag = Query.Tag("infra/lens-overview")

/** The workloads behind some services (the rail's names, or the one picked); an empty list sends nothing. */
export class ListServiceWorkloads extends Query.Service<ListServiceWorkloads>()(
	"maple/ListServiceWorkloads",
	{
		args: { ...WindowFields, services: Schema.Array(Schema.String) },
		success: ServiceWorkloads,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraTag, LensOverviewTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, services }) =>
		warehouseRead(
			Effect.map(
				getServiceWorkloads({ data: { startTime, endTime, services: [...services] } }),
				(response) => response.workloads,
			),
		),
	)
}

/** The fields of a `getServiceDetailOverview` point the lens reads. */
export const ServicePoint = Schema.Struct({
	bucket: Schema.String,
	p99LatencyMs: Schema.Number,
	throughput: Schema.Number,
	totalCount: Schema.Number,
})
export type ServicePoint = typeof ServicePoint.Type

export class RetryLensOverview extends Command.Service<RetryLensOverview>()("infra/RetryLensOverview", {
	invalidates: () => [LensOverviewTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The picked service's p99 latency and throughput per bucket. */
export class ReadLensServiceOverview extends Query.Service<ReadLensServiceOverview>()(
	"maple/ReadLensServiceOverview",
	{
		args: { ...WindowFields, serviceName: Schema.String },
		success: Schema.Array(ServicePoint),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraTag, LensOverviewTag],
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(getServiceDetailOverview({ data: input }), (response) =>
				Arr.map(response.data, (point) => ({
					bucket: point.bucket,
					p99LatencyMs: point.p99LatencyMs,
					throughput: point.throughput,
					totalCount: point.totalCount,
				})),
			),
		),
	)
}
