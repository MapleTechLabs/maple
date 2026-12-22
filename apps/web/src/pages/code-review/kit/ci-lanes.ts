/**
 * The CI tables' columns, each joining at the page width that still leaves the name about 200px.
 * Heads, cells and skeletons share them, so a head never shows without its cells.
 */
export const WORKFLOW_LANE = {
	lastRun: "hidden @min-[590px]/page:table-cell",
	ciTime: "hidden @min-[690px]/page:table-cell",
	percentile: "hidden @min-[880px]/page:table-cell",
} as const

export const JOB_LANE = {
	retried: "hidden @min-[490px]/page:table-cell",
	percentile: "hidden @min-[690px]/page:table-cell",
	wait: "hidden @min-[880px]/page:table-cell",
} as const

export const RUN_LANE = {
	duration: "hidden @min-[480px]/page:table-cell",
	links: "hidden @min-[670px]/page:table-cell",
	started: "hidden @min-[740px]/page:table-cell",
	/** The run's own cell carries the duration and the trace link until their columns join. */
	durationInline: "@min-[480px]/page:hidden",
	linksInline: "@min-[670px]/page:hidden",
	result: "w-24 @min-[480px]/page:w-36",
} as const
