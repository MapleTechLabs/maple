// The framework-free part of `./chart-skeleton`: what Effect UI code takes from it.

// The chart loading skeleton, in every ghost shape. `chartLoading` is in `chart-state.ts`; the
// newer ghosts are in `chart-skeleton-shapes.ts`.

export type ChartSkeletonVariant =
	| "line"
	| "area"
	| "bar"
	| "histogram"
	| "heatmap"
	| "hbar"
	| "funnel"
	| "funnel-dropoff"
	| "paths"
	| "pie"
	| "gauge"
	| "stat"
