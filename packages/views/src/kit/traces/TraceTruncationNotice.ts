// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Option } from "effect"
import { truncationLabel } from "../../traces/trace-coverage"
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
