// A waterfall row and its pixel duration bar.

/** A row under an active span search: a miss dims, a match is ringed, the stepped-to one more so. */
export type RowSearch = "none" | "dimmed" | "matched" | "current"

export type RowContext = Readonly<{
	totalDurationMs: number
	traceStartTime: string
	isExpanded: boolean
	isSelected: boolean
	search: RowSearch
}>
