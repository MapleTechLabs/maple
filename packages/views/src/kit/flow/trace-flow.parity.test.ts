// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Layer, Option, Record as Rec } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { chain, RICH_TRACE, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { componentHtml, effectUiHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { flowSpanNode } from "../../service-map/trace-flow/node-card"
import * as FoldkitFlow from "../../service-map/trace-flow/trace-flow"
import { view as foldkitView } from "../../service-map/trace-flow/view"
import { describeSpan } from "../../service-map/trace-flow/span-category"
import type { MeasuredNode } from "../../service-map/xyflow/geometry"
import type { TraceData } from "../../traces/trace-data"
import { FlowSpanNode } from "./TraceFlowParts"
import { flowGraphOf, traceFlowProbe, type TraceFlowModel, type TraceFlowProps } from "./TraceFlow"

const propsOf = (trace: TraceData, selectedSpanId: string | null = null): TraceFlowProps => ({
	rootSpans: trace.rootSpans,
	totalDurationMs: trace.totalDurationMs,
	services: [...new Set(Arr.map(trace.spans, (span) => span.serviceName))],
	selectedSpanId,
})

/** Every node measured at the card's size with its two handles, on an 1200 x 800 pane. */
const measured = (props: TraceFlowProps, model: TraceFlowModel): TraceFlowModel => {
	const graph = flowGraphOf(props)
	return {
		...model,
		canvas: {
			...model.canvas,
			pane: { width: 1200, height: 800 },
			extent: { width: 1200, height: 800 },
			viewport: { x: 40, y: 20, zoom: 0.8 },
			measured: Rec.fromEntries(
				Arr.map(graph.nodes, (node): readonly [string, MeasuredNode] => [
					node.id,
					{
						id: node.id,
						width: 280,
						height: 56,
						handles: [
							{ type: "target", position: "top", x: 140, y: 0, width: 0, height: 0 },
							{ type: "source", position: "bottom", x: 140, y: 56, width: 0, height: 0 },
						],
					},
				]),
			),
		},
	}
}

/** The Foldkit flow and the port at one Model and selection: `null` when the markup is the same. */
const difference = async (props: TraceFlowProps, model: TraceFlowModel): Promise<string | null> => {
	const graph = flowGraphOf(props)
	const foldkitModel = { ...model, selectedSpanId: Option.fromNullishOr(props.selectedSpanId) }
	const [want, got] = await Promise.all([
		foldkitHtml((h: HtmlBuilder<unknown>) => foldkitView(h, graph, foldkitModel, (message) => message)),
		componentHtml(traceFlowProbe(model), props, Layer.empty),
	])
	return firstDifference(want, got)
}

const initial = FoldkitFlow.init()
const RICH = propsOf(RICH_TRACE)

describe("trace flow parity", () => {
	it("unmeasured: every node hidden, no edges", async () => {
		expect(await difference(RICH, initial)).toBeNull()
	})

	it("measured on a panned, zoomed pane: nodes, edges, minimap and dots", async () => {
		expect(await difference(RICH, measured(RICH, initial))).toBeNull()
	})

	it("a selected span rings its card", async () => {
		const selected = propsOf(RICH_TRACE, spanIdOf("db"))
		expect(await difference(selected, measured(selected, initial))).toBeNull()
	})

	it("a hovered edge widens and shows its full label", async () => {
		const model = measured(RICH, initial)
		const edges = flowGraphOf(RICH).edges
		expect(edges.length).toBeGreaterThan(2)
		await Promise.all(
			Arr.map(edges, async (edge) =>
				expect(await difference(RICH, { ...model, hoveredEdgeId: Option.some(edge.id) })).toBeNull(),
			),
		)
	})

	it("combined siblings draw one card with a count", async () => {
		const trace = traceOf([
			spanNode("root", 0, [
				spanNode("same", 1, [], { spanName: "GET /item" }),
				spanNode("same2", 1, [], { spanName: "GET /item" }),
				spanNode("same3", 1, [], { spanName: "GET /item", statusCode: "Error" }),
			]),
		])
		const props = propsOf(trace)
		expect(Arr.some(flowGraphOf(props).nodes, (node) => node.data.count > 1)).toBe(true)
		expect(await difference(props, measured(props, initial))).toBeNull()
	})

	it("a trace past the node limit says so instead", async () => {
		const props = propsOf(traceOf([chain("c", 0, FoldkitFlow.MAX_FLOW_NODES + 1)]))
		expect(flowGraphOf(props).nodeCount).toBeGreaterThan(FoldkitFlow.MAX_FLOW_NODES)
		expect(await difference(props, initial)).toBeNull()
	})

	it("every span kind's card, selected or not", async () => {
		const nodes = flowGraphOf(RICH).nodes
		expect(
			new Set(Arr.map(nodes, (node) => describeSpan(node.data.span).category.id)).size,
		).toBeGreaterThan(2)
		await Promise.all(
			Arr.flatMap(nodes, (node) =>
				Arr.map([false, true], async (isSelected) => {
					const [want, got] = await Promise.all([
						foldkitHtml((h: HtmlBuilder<unknown>) =>
							h.div([], flowSpanNode(h, node.id, node.data, isSelected)),
						),
						effectUiHtml((h) => h.div.children(FlowSpanNode(h, node.id, node.data, isSelected))),
					])
					expect(firstDifference(want, got)).toBeNull()
				}),
			),
		)
	})
})
