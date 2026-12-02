import { type TypographySize, type TypographyTone, type TypographyWeight } from "./typography.helpers"
import { type ServiceDotSize } from "./values.helpers"

// The framework-free part of `./service-label`: what Effect UI code takes from it.

// Every page names a service the same way: its colour dot, then its name in the surrounding
// face. A name too long for its lane truncates and keeps the whole name in `title`.

export type ServiceLabelTruncate = "end" | "middle" | "none"

export type ServiceLabelBaseOptions = Readonly<{
	serviceName: string
	/** The dot's size; `lg` sits beside a page title. */
	dot?: ServiceDotSize
	size?: TypographySize
	tone?: TypographyTone
	weight?: TypographyWeight
	/** `end` (the default) ellipsizes the tail, `middle` keeps the tail readable, `none` never cuts. */
	truncate?: ServiceLabelTruncate
	/** Layout only: the lane's width, `shrink-0`, margins. */
	className?: string
}>
