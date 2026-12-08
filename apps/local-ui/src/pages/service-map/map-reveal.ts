/**
 * The service map laid out and measured as a browser would leave it, for tests and baselines: ELK
 * answers with the synchronous layout, the pane has a size and every card is measured.
 */
import {
	computeNodePositions,
	DB_NODE_PREFIX,
	DEFAULT_LAYOUT_CONFIG,
} from "@maple/views/service-map/graph/service-map-utils"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"

export const revealedMap = (map: ServiceMap.Model): ServiceMap.Model => {
	const positions = Rec.fromEntries(
		computeNodePositions([...map.graph.nodes], [...map.graph.edges], { ...DEFAULT_LAYOUT_CONFIG }),
	)
	const laid = ServiceMap.update(
		map,
		ServiceMap.Message.SucceededElkLayout({ signature: map.graph.signature, positions }),
	).model
	const sized = { ...laid, canvas: { ...laid.canvas, pane: { width: 1440, height: 800 } } }
	const measured = Canvas.Message.MeasuredNodes({
		nodes: Arr.map(sized.graph.nodes, (node) => ({ id: node.id, width: 220, height: 61, handles: [] })),
	})
	return ServiceMap.update(sized, ServiceMap.Message.GotCanvasMessage({ message: measured })).model
}

/** The map with `nodeId` picked: its panel opens. */
export const pickedMap = (map: ServiceMap.Model, nodeId: string): ServiceMap.Model =>
	ServiceMap.update(map, ServiceMap.Message.PickedNode({ nodeId })).model

/** The first database node's id. */
export const firstDbNodeId = (map: ServiceMap.Model): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(map.graph.nodes, (node) => Str.startsWith(DB_NODE_PREFIX)(node.id)),
			(node) => node.id,
		),
		() => "",
	)
