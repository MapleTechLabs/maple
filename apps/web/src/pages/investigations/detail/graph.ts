/** The provenance graph's placement: pure arithmetic over the investigation and the pane. */
import * as Num from "effect/Number"
import type { V2Investigation } from "@maple/domain/http/v2"
import type { Model as CanvasModel } from "@maple/views/service-map/xyflow/canvas"
import { buildProvenanceGraph, type ProvenanceGraph } from "@maple/web-data/investigations/provenance-graph"

const MIN_FIT = 0.68
const FIT_PADDING = 0.06
/** Room above the graph for the column headings, which sit 20px over their column. */
export const HEADING_GUTTER = 28
/** Room below it for the control bar, which overlaps the canvas's bottom-left corner. */
export const CONTROL_GUTTER = 34

const graphs = new WeakMap<V2Investigation, Readonly<{ timeZone: string; graph: ProvenanceGraph }>>()

/** The causal chain the canvas draws, built once per investigation row and zone. */
export const graphOf = (investigation: V2Investigation, timeZone: string): ProvenanceGraph => {
	const kept = graphs.get(investigation)
	if (kept !== undefined && kept.timeZone === timeZone) return kept.graph
	const graph = buildProvenanceGraph(investigation, timeZone)
	graphs.set(investigation, { timeZone, graph })
	return graph
}

/** The zoom the placement settles on for a pane this wide; floored so the verdict words stay words. */
export const fitScale = (paneWidth: number, graph: ProvenanceGraph): number =>
	paneWidth > 0
		? Num.ReducerMin.combine(
				1,
				Num.ReducerMax.combine(
					MIN_FIT,
					Num.divideUnsafe(
						Num.multiply(paneWidth, Num.subtract(1, Num.multiply(FIT_PADDING, 2))),
						graph.width,
					),
				),
			)
		: 1

/**
 * `place()`: centre the graph, or anchor it left once the zoom clamps so the cause stays on screen.
 * A reader who moved the camera keeps it; a pane not measured yet is left alone.
 */
export const placeCanvas = (canvas: CanvasModel, graph: ProvenanceGraph): CanvasModel => {
	if (canvas.movedByUser || canvas.pane.width <= 0) return canvas
	const width = canvas.pane.width
	const zoom = fitScale(width, graph)
	const drawn = Num.multiply(graph.width, zoom)
	return {
		...canvas,
		viewport: {
			x:
				drawn > width
					? Num.multiply(width, FIT_PADDING)
					: Num.divideUnsafe(Num.subtract(width, drawn), 2),
			y: Num.multiply(HEADING_GUTTER, zoom),
			zoom,
		},
	}
}
