import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { buildSourceGraph, declutterGraph } from "./graph"
import { drawableEdges } from "./layers"
import type { MeasuredNode, XY } from "../xyflow/geometry"

it("reserves all measured rates before adding optional wiring labels", () => {
	// The middle rate fits only below its line. A second row above the first
	// line would occupy that gap, while its own label can also fit below.
	const positions: Record<string, XY> = {}
	const measured: Record<string, MeasuredNode> = {}
	const edges = Arr.map([0, -60, -80], (y, i) => {
		const sourceService = `s${i}`
		const targetService = `t${i}`
		positions[sourceService] = { x: 0, y }
		positions[targetService] = { x: 200, y }
		for (const id of [sourceService, targetService]) {
			measured[id] = {
				id,
				width: 20,
				height: 16,
				handles: [
					{ type: "source", position: "right", x: 20, y: 8, width: 0, height: 0 },
					{ type: "target", position: "left", x: 0, y: 8, width: 0, height: 0 },
				],
			}
		}
		return {
			sourceService,
			targetService,
			callCount: 1,
			estimatedCallCount: 1,
			errorCount: 0,
			errorRate: 0,
			avgDurationMs: 1,
			maxDurationMs: 1,
			hasSampling: false,
			samplingWeight: 1,
		}
	})
	const source = buildSourceGraph({ edges, serviceOverviews: [], durationSeconds: 1 })
	const first = source.flowEdges[0]?.data
	if (!first) throw new Error("Missing first edge")
	first.wiring = { status: "observedOnly" }
	const graph = declutterGraph(
		source,
		{ minTrafficPct: 0, collapsedNamespaces: [], focus: null },
		new Set(),
	)
	const links = drawableEdges(graph, positions, measured)
	expect(links).toHaveLength(3)
	for (const link of links) expect(link.label).toBeDefined()
	expect(links[0]?.showWiring).toBe(true)
})
