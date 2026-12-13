import {
	DEFAULT_LAYOUT_CONFIG,
	NS_LABEL_HEIGHT,
	NS_PADDING_X,
	NS_PADDING_Y,
} from "../graph/service-map-utils"
import type { MeasuredNode } from "../xyflow/geometry"
import type { EffectiveGraph } from "./graph"
import type { Positions } from "./service-map"
import { Number as Num, Array as Arr } from "effect"

// The dotted namespace boxes the service map derives from node extents, and their node.

const FALLBACK_NODE_WIDTH = DEFAULT_LAYOUT_CONFIG.nodeWidth
const FALLBACK_NODE_HEIGHT = DEFAULT_LAYOUT_CONFIG.nodeHeight

const nsGroupId = (namespace: string) => `nsgroup:${encodeURIComponent(namespace)}`

export interface NamespaceBox {
	readonly id: string
	readonly namespace: string
	readonly position: { readonly x: number; readonly y: number }
	readonly width: number
	readonly height: number
}

/** Each namespace's box: its nodes' extent (measured, else the fallback size) plus padding. */
export const namespaceBoxRects = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Readonly<Record<string, MeasuredNode>>,
): ReadonlyArray<NamespaceBox> => {
	const extents = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>()
	for (const node of graph.nodes) {
		const ns = node.data.namespace
		if (!ns) continue
		const w = measured[node.id]?.width ?? FALLBACK_NODE_WIDTH
		const hgt = measured[node.id]?.height ?? FALLBACK_NODE_HEIGHT
		const { x, y } = positions[node.id] ?? node.position
		const ext = extents.get(ns)
		if (ext) {
			ext.minX = Num.ReducerMin.combine(ext.minX, x)
			ext.minY = Num.ReducerMin.combine(ext.minY, y)
			ext.maxX = Num.ReducerMax.combine(ext.maxX, Num.sum(x, w))
			ext.maxY = Num.ReducerMax.combine(ext.maxY, Num.sum(y, hgt))
		} else extents.set(ns, { minX: x, minY: y, maxX: Num.sum(x, w), maxY: Num.sum(y, hgt) })
	}
	return Arr.map([...extents], ([ns, ext]) => ({
		id: nsGroupId(ns),
		namespace: ns,
		position: {
			x: Num.subtract(ext.minX, NS_PADDING_X),
			y: Num.subtract(ext.minY, Num.sum(NS_LABEL_HEIGHT, NS_PADDING_Y)),
		},
		width: Num.sum(Num.subtract(ext.maxX, ext.minX), Num.multiply(NS_PADDING_X, 2)),
		height: Num.sum(
			Num.sum(Num.subtract(ext.maxY, ext.minY), NS_LABEL_HEIGHT),
			Num.multiply(NS_PADDING_Y, 2),
		),
	}))
}
