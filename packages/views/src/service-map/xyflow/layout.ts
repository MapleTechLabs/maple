import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import type { XY } from "./geometry"

// A layered top-to-bottom layout for small editable graphs (alert flows), by ELK as the service
// map lays out, on the main thread: these graphs are a few dozen nodes at most.

export interface LayoutNode {
	readonly id: string
	readonly width: number
	readonly height: number
}

export interface LayoutEdge {
	readonly source: string
	readonly target: string
}

export class GraphLayoutError extends Schema.TaggedError<GraphLayoutError>()(
	"@maple/views/GraphLayoutError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

const OPTIONS = {
	"elk.algorithm": "layered",
	"elk.direction": "DOWN",
	"elk.edgeRouting": "POLYLINE",
	"elk.layered.spacing.nodeNodeBetweenLayers": "72",
	"elk.spacing.nodeNode": "48",
	"elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
	"elk.layered.cycleBreaking.strategy": "GREEDY_MODEL_ORDER",
} satisfies Record<string, string>

/** Each node's top-left corner, keyed by id; edges to unknown nodes are dropped. */
export const layoutTopDown = (
	nodes: ReadonlyArray<LayoutNode>,
	edges: ReadonlyArray<LayoutEdge>,
): Effect.Effect<Record<string, XY>, GraphLayoutError> => {
	const ids = new Set(Arr.map(nodes, (node) => node.id))
	const kept = Arr.filter(edges, (edge) => ids.has(edge.source) && ids.has(edge.target))
	return Effect.tryPromise({
		try: () =>
			import("elkjs/lib/elk.bundled.js").then((module) =>
				new module.default().layout({
					id: "root",
					layoutOptions: OPTIONS,
					children: Arr.map(nodes, (node) => ({
						id: node.id,
						width: node.width,
						height: node.height,
					})),
					edges: Arr.map(kept, (edge, index) => ({
						id: `e${index}`,
						sources: [edge.source],
						targets: [edge.target],
					})),
				}),
			),
		catch: (cause) => new GraphLayoutError({ message: "The graph layout failed", cause }),
	}).pipe(
		Effect.map((root) =>
			Rec.fromEntries(
				Arr.map(
					root.children ?? [],
					(child) => [child.id, { x: child.x ?? 0, y: child.y ?? 0 }] as const,
				),
			),
		),
	)
}
