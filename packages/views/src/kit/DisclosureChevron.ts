import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "./Icon"

// `DisclosureChevron` (Effect UI): the chevron on anything that folds open (a row, a panel, a raw payload).
// It is one glyph that turns, never two that swap, so the eye follows it from closed to open.

/** The chevron's own look, for one a parent attribute turns: add `group-data-panel-open:rotate-90` or the like. */
export const disclosureChevronStyles =
	"shrink-0 transition-[rotate] duration-150 ease-out motion-reduce:transition-none"

export type DisclosureChevronOptions = Readonly<{
	isOpen: boolean
	/** `right` turns down when open, `down` flips up. */
	direction?: "right" | "down" | undefined
	size?: number | undefined
	className?: string | undefined
}>

export const DisclosureChevron = <M>(h: Html.H<M>, options: DisclosureChevronOptions) => {
	const isRight = options.direction !== "down"
	return Icon(h, isRight ? "ChevronRightIcon" : "ChevronDownIcon", {
		size: options.size,
		className: cn(
			disclosureChevronStyles,
			options.isOpen && (isRight ? "rotate-90" : "rotate-180"),
			options.className,
		),
	})
}
