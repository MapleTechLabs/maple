// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Option } from "effect"
import { namesUnloadedSpan, truncationLabel } from "../../traces/trace-coverage"
import type { TraceData } from "../../traces/trace-data"
import { Alert, AlertDescription, AlertTitle } from "../Alert"
import { Icon } from "../Icon"

// The notice over a trace cut at the span cap (Effect UI): how many of its spans the views show.
// Nothing for a trace that is shown whole.

export const TraceTruncationNotice = <M>(
	h: Html.H<M>,
	trace: Pick<TraceData, "spans" | "truncated" | "totalSpanCount">,
	className?: string,
) =>
	Option.match(truncationLabel(trace), {
		onNone: () => null,
		onSome: (label) =>
			Alert(h, { size: "sm", role: "status", className }).children(
				Icon(h, "CircleInfoIcon", { size: 14 }),
				AlertTitle(h).children(label),
				AlertDescription(h).children(
					"This trace has more spans than one view loads. The durations, counts and views here cover only the spans shown.",
				),
			),
	})

/**
 * The notice for a URL that names a span the trace did not load. It does not say why: a read that
 * is not cut may still have missed a stored span. Nothing when the span is loaded.
 */
export const MissingSpanNotice = <M>(
	h: Html.H<M>,
	trace: Pick<TraceData, "rootSpans">,
	spanId: string | undefined,
	className?: string,
) =>
	namesUnloadedSpan(trace.rootSpans, spanId)
		? Alert(h, { size: "sm", role: "status", className }).children(
				Icon(h, "CircleInfoIcon", { size: 14 }),
				AlertTitle(h).children("The linked span is not shown"),
				AlertDescription(h).children("It is not among the spans this view loaded for the trace."),
			)
		: null
