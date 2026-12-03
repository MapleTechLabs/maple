// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import type { FlamegraphProps } from "@maple/views/kit/traces/Flamegraph"
import type { TraceFlowProps } from "@maple/views/kit/flow/TraceFlow"
import { Schema } from "effect"
import { BASE_TIME, ROOT_SPANS, SERVICES, TOTAL_DURATION_MS } from "./fixture"

export const FLAME_ID = "trace-explorer-flamegraph"

/** The fixture trace as the kit's flow takes it; the selection is filled in per render. */
export const flowProps = (selectedSpanId: string | null): TraceFlowProps => ({
	rootSpans: ROOT_SPANS,
	totalDurationMs: TOTAL_DURATION_MS,
	services: SERVICES,
	selectedSpanId,
	// The artifact frames the whole trace, however small its nodes come out.
	isFitAll: true,
})

export const flameProps = (selectedSpanId: string | null): FlamegraphProps => ({
	id: FLAME_ID,
	rootSpans: ROOT_SPANS,
	totalDurationMs: TOTAL_DURATION_MS,
	traceStartTime: BASE_TIME,
	services: SERVICES,
	selectedSpanId,
})

export const Tab = Schema.Literals(["flow", "waterfall", "flamegraph"])
export type Tab = typeof Tab.Type

export const TraceExplorerModel = Schema.Struct({
	tab: Tab,
	/** One selection shared by the three tabs. */
	selectedSpanId: Schema.NullOr(Schema.String),
})
export type Model = typeof TraceExplorerModel.Type

export const TraceExplorerMessage = UiSchema.TaggedEnum({
	ClickedTab: { tab: Tab },
	ClickedWaterfallRow: { spanId: Schema.String },
	/** A flow node or a flamegraph bar was clicked. */
	SelectedSpan: { spanId: Schema.String },
})
export type Message = typeof TraceExplorerMessage.Type
