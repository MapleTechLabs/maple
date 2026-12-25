import { Option } from "effect"
import { findSpanById } from "../service-map/trace-flow/flow-graph"
import type { SpanNodeData, TraceData } from "./trace-data"

// How much of what was sent a trace view stands for: the span cap on one read, and sampling.

type Coverage = Pick<TraceData, "spans" | "truncated" | "totalSpanCount">

const count = (value: number): string => value.toLocaleString("en-US")

/**
 * What a trace not known to be whole says of itself: "Showing 5,000 of 12,431 spans", or without
 * the total when it could not be counted. None for a whole trace. The shown spans may be the
 * ones around a linked time, so they are never called "the first".
 */
export const truncationLabel = (trace: Coverage): Option.Option<string> => {
	const shown = count(trace.spans.length)
	if (trace.truncated === false && trace.totalSpanCount === undefined)
		return Option.some(`Showing ${shown} spans, the trace may have more`)
	if (trace.truncated !== true) return Option.none()
	return Option.some(
		Option.match(
			// A count at or under what is shown would read as "5,000 of 5,000".
			Option.filter(Option.fromNullishOr(trace.totalSpanCount), (total) => total > trace.spans.length),
			{
				onNone: () => `Showing ${shown} spans of a larger trace`,
				onSome: (total) => `Showing ${shown} of ${count(total)} spans`,
			},
		),
	)
}

/** A sample rate as the N of "1 in N": whole from 10 up, else at most two decimals. */
const rateText = (rate: number): string =>
	rate.toLocaleString("en-US", { maximumFractionDigits: rate >= 10 ? 0 : 2 })

/**
 * "sampled 1 in N" for a span whose stored row stands for N spans. None when it was not sampled
 * (rate 1), or the source does not read the rate.
 */
export const sampledLabel = (sampleRate: number | undefined): Option.Option<string> =>
	Option.fromNullishOr(sampleRate).pipe(
		Option.filter((rate) => Number.isFinite(rate) && rate > 1),
		Option.map(rateText),
		// A rate that rounds down to 1 (under 1.005) is not worth a label.
		Option.filter((text) => text !== "1"),
		Option.map((text) => `sampled 1 in ${text}`),
	)

/** Whether the loaded spans hold `spanId` itself: the placeholder for an absent parent does not count. */
export const hasLoadedSpan = (rootSpans: ReadonlyArray<SpanNodeData>, spanId: string): boolean => {
	const node = findSpanById(rootSpans, spanId)
	return node !== undefined && node.isMissing !== true
}

/**
 * Whether the URL names a span the loaded tree does not hold: past the span cap, outside the read,
 * or never stored. An absent parent's placeholder counts as held: its own panel says it is missing.
 */
export const namesUnloadedSpan = (
	rootSpans: ReadonlyArray<SpanNodeData>,
	spanId: string | undefined,
): boolean => spanId !== undefined && spanId !== "" && findSpanById(rootSpans, spanId) === undefined
