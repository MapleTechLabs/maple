// Head sampling for root traces: a trace-id-ratio decision, made once where the
// trace starts. Children follow their parent, which Effect already enforces.
//
// A kept trace carries the W3C consistent-probability threshold (`ot=th:<hex>`)
// in `tracestate`, which Maple's warehouse reads back as the span's weight
// (`SampleRate`), so request counts stay realistic.
import { rejectionThreshold, resolveSampleRate } from "@maple/sdk-core"
import { Option, String as Str } from "effect"

/** The head sampling option of the server presets. */
export interface MapleSamplingOptions {
	/**
	 * Share of new traces to export, from `0` to `1`. Default: every trace.
	 *
	 * The decision is made once, where a trace starts, from its trace id. Spans that join a
	 * trace follow its decision instead, whether the parent ran in this process or arrived in
	 * a `traceparent` header. A kept trace carries the W3C threshold (`tracestate: ot=th:...`),
	 * so Maple weights it by the inverse of the rate and request counts stay realistic.
	 *
	 * Errors recorded outside a span and server-side `track()` events are not sampled.
	 */
	readonly traceSampleRate?: number | undefined
}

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

const decideAt = (raw: number | undefined): HeadSampler["decide"] => {
	// Out of range is a typo, not a policy: it warns and clamps.
	const rate = resolveSampleRate("traceSampleRate", raw)
	if (rate >= 1) return always(KEEP)
	if (rate <= 0) return always(DROP)
	const threshold = rejectionThreshold(rate)
	const rejectBelow = BigInt(`0x${Str.padEnd(RANDOMNESS_HEX_DIGITS, "0")(threshold)}`)
	const kept: RootDecision = { sampled: true, traceState: `ot=th:${threshold}` }
	return (traceId) =>
		BigInt(`0x${Str.takeRight(RANDOMNESS_HEX_DIGITS)(traceId)}`) >= rejectBelow ? kept : DROP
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

/** A sampler for a rate already known, or none when it is unset. */
export const headSamplerAt = (rate: number | undefined): HeadSampler | undefined =>
	Option.getOrUndefined(Option.map(Option.fromNullishOr(rate), (known) => makeHeadSampler(() => known)))
