// The framework-free part of `./delta`: what Effect UI code takes from it.

// Change against a previous window.

/** Relative change from `previous` to `current`, or null when there is no baseline. */
export const relativeChange = (current: number, previous: number): number | null =>
	!Number.isFinite(previous) || previous <= 0 || !Number.isFinite(current)
		? null
		: (current - previous) / previous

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
