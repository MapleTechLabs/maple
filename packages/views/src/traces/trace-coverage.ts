import { Option } from "effect"
import type { TraceData } from "./trace-data"

// How much of what was sent a trace view stands for: the span cap on one read, and sampling.

type Coverage = Pick<TraceData, "spans" | "truncated" | "totalSpanCount">

/**
 * What a trace cut at the span cap says of itself: "Showing 5,000 of 12,431 spans", or without
 * the total when it could not be counted. None for a trace that is shown whole.
 */
export const truncationLabel = (trace: Coverage): Option.Option<string> => {
	if (trace.truncated !== true) return Option.none()
	const shown = trace.spans.length.toLocaleString()
	return Option.some(
		Option.match(
			// A count at or under what is shown would read as "5,000 of 5,000".
			Option.filter(Option.fromNullishOr(trace.totalSpanCount), (total) => total > trace.spans.length),
			{
				onNone: () => `Showing the first ${shown} spans`,
				onSome: (total) => `Showing ${shown} of ${total.toLocaleString()} spans`,
			},
		),
	)
}

/** A sample rate as the N of "1 in N": whole when it is, else one decimal. */
const rateText = (rate: number): string =>
	rate.toLocaleString(undefined, { maximumFractionDigits: rate >= 10 ? 0 : 1 })

/**
 * "sampled 1 in N" for a span whose stored row stands for N spans. None when it was not sampled
 * (rate 1), or the source does not read the rate.
 */
export const sampledLabel = (sampleRate: number | undefined): Option.Option<string> =>
	Option.fromNullishOr(sampleRate).pipe(
		Option.filter((rate) => Number.isFinite(rate) && rate > 1),
		Option.map(rateText),
		// A rate that rounds down to 1 is not worth a label.
		Option.filter((text) => text !== "1"),
		Option.map((text) => `sampled 1 in ${text}`),
	)
