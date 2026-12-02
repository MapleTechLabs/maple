// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Kubernetes pages' reads (nodes, pods, workloads, services). Each carries `InfraTag`, so Try
 * again and Reload (`RefreshInfra`) refetch them with the other infra reads.
 */
import {
	ListNodesResponse,
	ListPodsResponse,
	NodeDetailSummaryResponse,
	NodeFacetsResponse,
} from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getNodeFacets,
	listNodes,
	listPods,
	nodeDetailSummary,
	nodeInfraTimeseries,
} from "@maple/web-data/warehouse/infra"
import { SeriesData } from "../../page/kit/series"
import { Effect, Schema } from "effect"
import { InfraTag } from "./infra"
import { warehouseRead } from "./warehouse"

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }
const StringList = Schema.optional(Schema.Array(Schema.String))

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

export const NodeSummary = NodeDetailSummaryResponse.fields.data
export type NodeSummary = typeof NodeSummary.Type

/** The node's summary; `null` when it sent nothing in the window. */
export class ReadNodeSummary extends Query.Service<ReadNodeSummary>()("maple/ReadNodeSummary", {
	args: { ...WindowFields, nodeName: Schema.String },
	success: NodeSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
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
	args: { ...WindowFields, nodeName: Schema.String, metric: NodeMetric, bucketSeconds: Schema.Number },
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
