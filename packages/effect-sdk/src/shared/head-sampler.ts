// Head sampling for root traces: a trace-id-ratio decision, made once where the
// trace starts. Children follow their parent, which Effect already enforces.
//
// A kept trace carries the W3C consistent-probability threshold (`ot=th:<hex>`)
// in `tracestate`, which Maple's warehouse reads back as the span's weight
// (`SampleRate`), so request counts stay realistic.
import { rejectionThreshold } from "@maple/sdk-core"

export interface RootDecision {
	readonly sampled: boolean
	/** The `tracestate` every span of a kept trace carries; absent when nothing was dropped. */
	readonly traceState: string | undefined
}

export interface HeadSampler {
	/** Whether the new root trace with this id is exported. */
	readonly decide: (traceId: string) => RootDecision
}

const KEEP: RootDecision = { sampled: true, traceState: undefined }
const DROP: RootDecision = { sampled: false, traceState: undefined }

const always =
	(decision: RootDecision): HeadSampler["decide"] =>
	() =>
		decision

/** The 56 bits of randomness W3C Trace Context level 2 puts at the end of a trace id. */
const RANDOMNESS_HEX_DIGITS = 14

const decideAt = (rate: number | undefined): HeadSampler["decide"] => {
	if (rate === undefined || Number.isNaN(rate) || rate >= 1) return always(KEEP)
	if (rate <= 0) return always(DROP)
	const threshold = rejectionThreshold(rate)
	const rejectBelow = BigInt(`0x${threshold.padEnd(RANDOMNESS_HEX_DIGITS, "0")}`)
	const kept: RootDecision = { sampled: true, traceState: `ot=th:${threshold}` }
	return (traceId) =>
		BigInt(`0x${traceId.slice(-RANDOMNESS_HEX_DIGITS)}`) >= rejectBelow ? kept : DROP
}

/**
 * `rate` is the share of root traces to keep, 0 to 1; unset keeps everything.
 * It is read at the first decision, not here, so a preset built at module scope
 * can take it from an environment that is only readable later.
 */
export const makeHeadSampler = (rate: () => number | undefined): HeadSampler => {
	let decide: HeadSampler["decide"] | undefined
	return { decide: (traceId) => (decide ??= decideAt(rate()))(traceId) }
}
