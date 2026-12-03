// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { makeIsland } from "../effect-island/island"
import { type Message, type Model, TraceExplorerMessage, TraceExplorerModel } from "./trace-explorer/model"
import { TraceExplorerView } from "./trace-explorer/view"

/**
 * The trace explorer artifact on /features/distributed-tracing: the dashboard's trace flow and
 * flamegraph (the `@maple/views` kit) over a fixture trace, with a waterfall between them. One
 * selected span is shared by all three tabs; clicking it again clears it.
 */

const toggle = (model: Model, spanId: string): Model => ({
	...model,
	selectedSpanId: model.selectedSpanId === spanId ? null : spanId,
})

export const step = (model: Model, message: Message): Model =>
	TraceExplorerMessage.match(message, {
		ClickedTab: ({ tab }) => ({ ...model, tab }),
		ClickedWaterfallRow: ({ spanId }) => toggle(model, spanId),
		SelectedSpan: ({ spanId }) => toggle(model, spanId),
	})

export const init = (): Model => ({ tab: "flow", selectedSpanId: null })

const TraceVisualizationProps = Schema.Struct({})

const TraceVisualizationRoot = Html.component({
	name: "TraceVisualization",
	props: TraceVisualizationProps,
	model: TraceExplorerModel,
	message: TraceExplorerMessage,
}).make({
	init,
	update: ($, message) => $.set(step($.model, message)),
	view: (h, model) => TraceExplorerView(h, model),
})

export const TraceVisualization = makeIsland({
	component: TraceVisualizationRoot,
	Props: TraceVisualizationProps,
})
