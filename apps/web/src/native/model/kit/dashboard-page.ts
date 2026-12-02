// A dashboard page's width and gap presets, and the body class that unpins it below `md`.

export const UNPINNED_BODY = "max-md:flex-none max-md:overflow-visible"

// Every capped width is left-aligned on the page gutter, so the header, body and top bar share one edge.
export const PAGE_WIDTH = {
	full: null,
	wide: "max-w-(--breakpoint-2xl)",
	narrow: "max-w-3xl",
	settings: "max-w-4xl",
} as const

export const PAGE_GAP = { none: null, sm: "gap-3", md: "gap-4", lg: "gap-6" } as const

export type PageWidth = keyof typeof PAGE_WIDTH

export type PageGap = keyof typeof PAGE_GAP
