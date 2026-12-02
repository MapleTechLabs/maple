// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"

// `ScopeChip` (Effect UI), as `page/infra-integrations/kit/scope-chip`: what a panel is scoped to.
// With an explanation it is a trigger for the app tooltip.

export type ScopeChipOptions = Readonly<{
	tone?: "default" | "muted"
	className?: string
	/** The tooltip text when the chip carries an explanation. */
	explanation?: string
}>

/** A small mono chip naming a panel's scope; chain `.children(...)`. */
export const ScopeChip = <M>(h: Html.H<M>, options: ScopeChipOptions = {}) => {
	const chipClass = cn(
		"bg-surface-well font-normal",
		options.tone === "muted" ? "text-foreground-subtle" : "text-muted-foreground",
		options.className,
	)
	return options.explanation === undefined
		? Badge(h, { variant: "meta", size: "xs", mono: true, className: chipClass })
		: Badge(h, {
				variant: "meta",
				size: "xs",
				mono: true,
				className: cn(chipClass, "cursor-default"),
			}).attrs({ ...tooltipTrigger(options.explanation), "data-slot": "tooltip-trigger" })
}
