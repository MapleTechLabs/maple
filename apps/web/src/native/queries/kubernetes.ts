// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Kubernetes pages' reads (nodes, pods, workloads, services). Each carries `InfraTag`, so Try
 * again and Reload (`RefreshInfra`) refetch them with the other infra reads.
 */
import { ListNodesResponse, NodeFacetsResponse } from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getNodeFacets, listNodes } from "@maple/web-data/warehouse/infra"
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
