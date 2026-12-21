// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Waterfall, WaterfallEvents } from "@maple/views/kit/traces/Waterfall"
import type { TraceData } from "@maple/views/traces/trace-data"
import { ROW_HEIGHT } from "@maple/views/traces/waterfall/virtualize"
import { Array as Arr, Schema } from "effect"
import { makeIsland } from "../../effect-island/island"
import {
	BASE_TIME,
	CHECKOUT_TRACE_ID,
	ROOT_SPANS,
	TOTAL_DURATION_MS,
	WATERFALL_ROWS,
} from "../trace-explorer/fixture"
import { demoTrace, isDemoTraceId } from "./demo-traces"

const checkoutTrace: TraceData = {
	traceId: CHECKOUT_TRACE_ID,
	spans: Arr.map(WATERFALL_ROWS, ({ span }) => span),
	rootSpans: ROOT_SPANS,
	totalDurationMs: TOTAL_DURATION_MS,
	traceStartTime: BASE_TIME,
}

const LiveTraceWaterfallProps = Schema.Struct({
	/** Picks an integration page's example trace; without it, the checkout. */
	demo: Schema.optionalKey(Schema.String),
})

const LiveTraceWaterfallModel = Schema.Struct({ selectedSpanId: Schema.NullOr(Schema.String) })

const LiveTraceWaterfallMessage = UiSchema.TaggedEnum({
	SelectedSpanInWaterfall: { spanId: Schema.String },
})

const traceOf = (demo: string | undefined): TraceData =>
	demo !== undefined && isDemoTraceId(demo) ? demoTrace(demo).trace : checkoutTrace

const LiveTraceWaterfallRoot = Html.component({
	name: "LiveTraceWaterfall",
	props: LiveTraceWaterfallProps,
	model: LiveTraceWaterfallModel,
	message: LiveTraceWaterfallMessage,
}).make({
	init: () => ({ selectedSpanId: null }),
	update: {
		SelectedSpanInWaterfall: ($, { spanId }) => $.evolve({ selectedSpanId: spanId }),
	},
	view: (h, model) => {
		const trace = traceOf(h.props.demo)
		return Waterfall(h, {
			props: {
				idPrefix: h.props.demo ? `waterfall-${h.props.demo}` : undefined,
				rootSpans: trace.rootSpans,
				totalDurationMs: trace.totalDurationMs,
				traceStartTime: BASE_TIME,
				selectedSpanId: model.selectedSpanId,
				// The browser measures the rows when it mounts. The server can show this small trace in full.
				initialRowHeight: ROW_HEIGHT,
			},
			onEmit: (event) =>
				WaterfallEvents.match(event, {
					SelectedSpan: ({ spanId }) =>
						LiveTraceWaterfallMessage.SelectedSpanInWaterfall({ spanId }),
				}),
		})
	},
})

export const LiveTraceWaterfall = makeIsland({
	component: LiveTraceWaterfallRoot,
	Props: LiveTraceWaterfallProps,
})
