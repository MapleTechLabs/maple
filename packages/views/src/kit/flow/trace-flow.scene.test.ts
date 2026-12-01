// @effect-diagnostics experimentalApiUsage:off
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { RICH_TRACE, spanIdOf } from "../../fixtures/trace-fixture"
import { DEFAULT_GESTURES } from "../../service-map/xyflow/attach"
import { Message as CanvasMessage } from "../../service-map/xyflow/canvas"
import * as FoldkitFlow from "../../service-map/trace-flow/trace-flow"
import { viewportTransform } from "../../service-map/xyflow/viewport"
import { AttachFlowCanvas } from "./FlowCanvas"
import { flowGraphOf, TraceFlow, TraceFlowEvents, type TraceFlowProps } from "./TraceFlow"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS: TraceFlowProps = {
	rootSpans: RICH_TRACE.rootSpans,
	totalDurationMs: RICH_TRACE.totalDurationMs,
	services: [...new Set(Arr.map(RICH_TRACE.spans, (span) => span.serviceName))],
	selectedSpanId: null,
}

const LIMITS = { minZoom: 0.1, maxZoom: 2, gestures: DEFAULT_GESTURES }

const node = (id: string) => Locator.attr("data-id", id)
const edges = Locator.attr("data-testid", /^rf__edge-/)

/** What the mount reports once the pane has a size and every card was measured. */
const MEASURED = CanvasMessage.MeasuredNodes({
	nodes: Arr.map(flowGraphOf(PROPS).nodes, (flowNode) => ({
		id: flowNode.id,
		width: 280,
		height: 56,
		handles: [
			{ type: "target" as const, position: "top" as const, x: 140, y: 0, width: 0, height: 0 },
			{ type: "source" as const, position: "bottom" as const, x: 140, y: 56, width: 0, height: 0 },
		],
	})),
})
const RESIZED = CanvasMessage.ResizedPane({ width: 1200, height: 800 })

const ROOT = spanIdOf("root")

describe("trace flow", () => {
	it("hides cards until measured, then shows them with their on-screen edges and fits the camera", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(TraceFlow, PROPS)
				s.expectMount(AttachFlowCanvas(LIMITS))
					.expect(node(ROOT))
					.toHaveAttribute("style", /visibility: hidden/)
					.expect(edges)
					.toHaveCount(0)
					.mounted(AttachFlowCanvas, RESIZED)
					.mounted(AttachFlowCanvas, MEASURED)
					.expect(node(ROOT))
					.toHaveAttribute("style", /visibility: visible/)
					// Only edges whose box meets the fitted pane are drawn.
					.expect(edges)
					.toExist()
					.expect(Locator.attr("class", /xyflow__viewport/))
					.toHaveAttribute("style", /^transform: translate\(-?[\d.]+px,-?[\d.]+px\) scale\((?!1\))/)
			}),
		))

	it("a card click asks the page to select its span; the selection comes back as a prop", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(TraceFlow, PROPS)
				s.expectMount(AttachFlowCanvas(LIMITS))
					.click(node(spanIdOf("db")))
					.emitted(TraceFlowEvents.SelectedSpan({ spanId: spanIdOf("db") }))
			}),
		))

	it("Zoom In steps the camera and Fit view frames every node, as the Foldkit flow does", () =>
		expectSteps(
			Effect.gen(function* () {
				const graph = flowGraphOf(PROPS)
				const fold = (model: FoldkitFlow.Model, message: FoldkitFlow.Message) =>
					FoldkitFlow.update(graph)(model, message)
				const canvas = (message: CanvasMessage) => FoldkitFlow.Message.GotCanvasMessage({ message })
				const settled = Arr.reduce([canvas(RESIZED), canvas(MEASURED)], FoldkitFlow.init(), fold)
				const zoomed = fold(settled, canvas(CanvasMessage.ClickedZoomIn()))
				const fitted = fold(zoomed, FoldkitFlow.Message.ClickedFitView())
				const transform = (model: FoldkitFlow.Model) =>
					`transform: ${viewportTransform(model.canvas.viewport)}`
				const camera = Locator.attr("class", /xyflow__viewport/)
				const s = yield* HtmlScene.make(TraceFlow, PROPS)
				s.expectMount(AttachFlowCanvas(LIMITS))
					.mounted(AttachFlowCanvas, RESIZED)
					.mounted(AttachFlowCanvas, MEASURED)
					.expect(camera)
					.toHaveAttribute("style", transform(settled))
					.click(Locator.attr("title", "Zoom In"))
					.expect(camera)
					.toHaveAttribute("style", transform(zoomed))
					.click(Locator.text("Fit view"))
					.expect(camera)
					.toHaveAttribute("style", transform(fitted))
			}),
		))
})
