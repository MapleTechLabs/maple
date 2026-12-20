import type { DeclutterResult, DeclutterState } from "../graph/service-map-declutter"
import { applyDeclutter } from "../graph/service-map-declutter"
import type { BuildFlowElementsInput } from "../graph/service-map-utils"
import {
	buildFlowElements,
	DB_NODE_PREFIX,
	DEFAULT_LAYOUT_CONFIG,
	topologyKey,
} from "../graph/service-map-utils"
import { Order, Schema, Array as Arr, String as Str } from "effect"

/** The layout config in the graph signature: a config change re-lays every graph. */
const LAYOUT_CONFIG_KEY = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(DEFAULT_LAYOUT_CONFIG)

// The graph `ServiceMapCanvas` derives from warehouse rows (`buildFlowElements`) and the
// declutter stage on top of it. Derived once per input change and cached on the Model.

type FlowNode = ReturnType<typeof buildFlowElements>["nodes"][number]
type FlowEdge = ReturnType<typeof buildFlowElements>["edges"][number]

/** Rows plus the full flow graph built from them. */
export class SourceGraph {
	constructor(
		readonly rawNodes: ReadonlyArray<FlowNode>,
		readonly flowEdges: ReadonlyArray<FlowEdge>,
		/** Focusable, legend-listed service ids (no db nodes), sorted. */
		readonly services: ReadonlyArray<string>,
		/** A missing focus target may still arrive with an optional graph source. */
		readonly isPartial = false,
		/** Same underlying layout and navigation context, regardless of optional overlays. */
		readonly baseLayoutKey?: string,
		/** Known services without spans, even when the current view omits their cards. */
		readonly quietServices: ReadonlyArray<string> = [],
	) {}
}
export const SourceGraphSchema = Schema.instanceOf(SourceGraph)

export const buildSourceGraph = (input: BuildFlowElementsInput): SourceGraph => {
	const { nodes, edges } = buildFlowElements(input)
	const services = Arr.sort(
		new Set(
			Arr.map(
				Arr.filter(nodes, (n) => !Str.startsWith(DB_NODE_PREFIX)(n.id)),
				(n) => n.id,
			),
		),
		Order.String,
	)
	return new SourceGraph(nodes, edges, services)
}

/** The effective graph after declutter, with the layout signature it keys ELK on. */
export class EffectiveGraph {
	constructor(
		readonly declutter: DeclutterResult,
		/** `topology|namespaces|config|engine`; positions and fits are tied to it. */
		readonly signature: string,
	) {}
	get nodes(): ReadonlyArray<FlowNode> {
		return this.declutter.nodes
	}
	get edges(): ReadonlyArray<FlowEdge> {
		return this.declutter.edges
	}
}
export const EffectiveGraphSchema = Schema.instanceOf(EffectiveGraph)

export const declutterGraph = (
	source: SourceGraph,
	state: DeclutterState,
	exemptIds: ReadonlySet<string>,
): EffectiveGraph => {
	const declutter = applyDeclutter([...source.rawNodes], [...source.flowEdges], state, exemptIds)
	// A display limit or a trace-only view can hide a valid URL target.
	if (declutter.focusMissing && state.focus && source.quietServices.includes(state.focus.serviceId))
		declutter.focusMissing = false
	return new EffectiveGraph(declutter, layoutKey(declutter.nodes, declutter.edges))
}

export const layoutKey = (nodes: ReadonlyArray<FlowNode>, edges: ReadonlyArray<FlowEdge>) => {
	const nsKey = Arr.join(
		Arr.flatMap(nodes, (node) =>
			node.data.namespace ? [`${node.id}=${node.data.namespace}`] : [],
		).sort(),
		",",
	)
	return `${topologyKey(nodes, edges)}|${nsKey}|${LAYOUT_CONFIG_KEY}|elk3`
}

export type { FlowEdge, FlowNode }
