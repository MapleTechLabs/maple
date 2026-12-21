export const meterStyles = "relative h-1 min-w-0 overflow-hidden rounded-full bg-surface-strong"

export const meterFillStyles =
	"absolute inset-y-0 left-0 rounded-[inherit] transition-[width] duration-300 ease-out motion-reduce:transition-none"

export const meterFillUntonedStyles = "bg-primary/60"

/** `bar` a squarer bar for a row of figures, `hairline` the 1px-radius bar (design-rules: hairline bars). */
export const meterCornerStyles = { pill: "", bar: "rounded-xs", hairline: "rounded-2xs" } as const

/** A track in the tone's `-a2` wash, so the bar reads as one tone (a progress bar). */
export const meterToneTrackStyles = {
	crit: "bg-severity-error-a2",
	warn: "bg-severity-warn-a2",
	ok: "bg-severity-info-a2",
	info: "bg-severity-info-a2",
	done: "bg-severity-debug-a2",
	live: "bg-primary-a2",
	neutral: "bg-surface-strong",
} as const

export const segmentedBarStyles = "flex h-1.5 min-w-0 overflow-hidden rounded-full bg-surface-strong"

export const segmentedBarSegmentStyles =
	"h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"

export const backdropBarStyles = "pointer-events-none absolute inset-y-1.5 rounded-sm"

export const backdropBarLeftStyles = "left-2"

export const backdropBarRightStyles = "right-2"

export const levelMeterStyles = "inline-flex shrink-0 items-end gap-0.5"

export const levelMeterPipStyles = "h-3 w-1 rounded-xs"

export const levelMeterPipOnStyles = "bg-muted-foreground"

export const levelMeterPipGoodStyles = "bg-success"

export const levelMeterPipMidStyles = "bg-warning"

export const levelMeterPipBadStyles = "bg-destructive"

export const levelMeterPipOffStyles = "bg-surface-strong"
