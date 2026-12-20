import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import {
	middleTruncateHeadStyles,
	middleTruncateMonoStyles,
	middleTruncateStyles,
	middleTruncateTailStyles,
} from "./middle-truncate.styles"
// `MiddleTruncate` (Effect UI): keeps the last `tail` characters visible and ellipsizes the
// middle, as `../ui/middle-truncate`. Pure CSS; the full value is always in `title`.

// Keeps the last `tail` characters visible and ellipsizes the middle. Pure CSS; the full
// value is always in `title`.

export interface MiddleTruncateOptions {
	readonly text: string
	readonly tail?: number | undefined
	readonly mono?: boolean | undefined
	readonly className?: string | undefined
}

export const MiddleTruncate = <M>(h: Html.H<M>, options: MiddleTruncateOptions) => {
	const tail = options.tail ?? 12
	const chars = Array.from(options.text)
	const mono = (options.mono ?? false) && middleTruncateMonoStyles
	// Up to one character past the tail the value stays whole, a plain span, as the original.
	if (chars.length <= Num.increment(tail))
		return h.span
			.attrs({ class: cn("whitespace-pre", mono, options.className), title: options.text })
			.children(options.text)
	return h.span
		.attrs({ class: cn(middleTruncateStyles, mono, options.className), title: options.text })
		.children(
			h.span.class(middleTruncateHeadStyles).children(Arr.join(chars.slice(0, -tail), "")),
			h.span.class(middleTruncateTailStyles).children(Arr.join(chars.slice(-tail), "")),
		)
}
