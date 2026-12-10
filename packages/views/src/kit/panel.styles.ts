export const panelToneStyles = {
	default: "bg-card",
	muted: "bg-surface-sunken",
	background: "bg-background",
	/** The faint wash, for a status strip on the page. */
	faint: "bg-surface-faint",
	/** An inset well inside a card. */
	well: "bg-surface-well",
	// A toned box: its tone's `-a1` wash; pair it with the same `edge`.
	crit: "bg-severity-error-a1",
	warn: "bg-severity-warn-a1",
	live: "bg-primary-a1",
} as const

/** The frame's edge: the hairline, the quieter `border-subtle`, or a tone's `-a3` edge. */
export const panelEdgeStyles = {
	default: "",
	subtle: "border-border-subtle",
	crit: "border-severity-error-a3",
	warn: "border-severity-warn-a3",
	live: "border-primary-a3",
	/** The stronger failure edge, for a card that is itself the failure (a failed tool call). */
	critStrong: "border-severity-error-a4",
	/** The hairline named outright, over a hover or state that would tint it. */
	hairline: "border-border",
	/** No visible edge, the frame kept so the card does not shift when one appears. */
	none: "border-transparent",
} as const

/** Rows split by the quieter hairline. */
export const panelDividedStyles = "divide-y divide-border-subtle"

export const panelPaddingStyles = {
	sm: "p-3",
	md: "p-4",
} as const

export const panelStyles = "flex min-w-0 flex-col overflow-hidden rounded-md border"

export const panelHeaderStyles = "flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2.5"

export const panelHeaderDividedStyles = "border-b"

export const panelHeaderUndividedStyles = "pb-0"

/** The title line over its description. */
export const panelHeaderTitleStackStyles = "flex min-w-0 flex-col gap-0.5"

export const panelHeaderTitleRowStyles = "flex min-w-0 flex-wrap items-center gap-2"

export const panelHeaderActionStyles = "flex flex-wrap items-center gap-x-3 gap-y-1"

export const panelTitleStyles = "truncate text-2xs font-medium text-muted-foreground"

export const panelBodyStyles = "min-h-0 flex-1"
