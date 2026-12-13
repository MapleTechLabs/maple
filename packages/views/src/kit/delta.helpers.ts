// Framework-free state, ids and helpers the Effect UI kit reads.

// Change against a previous window.

/** Relative change from `previous` to `current`, or null when there is no baseline. */
import * as Num from "effect/Number"
export const relativeChange = (current: number, previous: number): number | null =>
	!Number.isFinite(previous) || previous <= 0 || !Number.isFinite(current)
		? null
		: Num.divideUnsafe(Num.subtract(current, previous), previous)

export interface DeltaBaseOptions {
	readonly ratio?: number | null
	readonly current?: number
	readonly previous?: number
	/** For metrics where down is good (error rate, latency). */
	readonly invert?: boolean
	readonly flatThreshold?: number
	readonly format?: (magnitude: number) => string
	readonly muteWorse?: boolean
	/** What the change is measured against, for the hover text. Default "the previous period". */
	readonly comparedWith?: string
	readonly className?: string
}
