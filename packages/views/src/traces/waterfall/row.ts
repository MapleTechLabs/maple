// A waterfall row and its pixel duration bar.

export type RowContext = Readonly<{
	totalDurationMs: number
	traceStartTime: string
	isExpanded: boolean
	isSelected: boolean
}>
