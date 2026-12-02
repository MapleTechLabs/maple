// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { RefreshButtonOptions as FoldkitRefreshButtonOptions } from "../ui/refresh-button.helpers"
import { refreshButtonIconPendingStyles, refreshButtonIconStyles } from "../ui/refresh-button.styles"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { tooltipTrigger } from "./TooltipTrigger"

// `RefreshButton` (Effect UI): its icon spins and it disables while the reload is pending, as
// `../ui/refresh-button`. `onRefresh` is the click's message.

export type RefreshButtonOptions<M> = FoldkitRefreshButtonOptions<M>

export const RefreshButton = <M>(h: Html.H<M>, options: RefreshButtonOptions<M>) => {
	const isPending = options.isPending ?? false
	const label = options.label ?? "Refresh"
	const size = options.size ?? "sm"
	const glyph = Icon(h, "ArrowRotateAnticlockwiseIcon", {
		className: cn(refreshButtonIconStyles, isPending && refreshButtonIconPendingStyles),
	})
	const isHidden = options.isHidden ?? false
	const isDisabled = (options.isDisabled ?? false) || isPending || isHidden
	const className = cn(options.className, isHidden && "invisible")
	const busy = { "aria-busy": isPending ? ("true" as const) : undefined }
	if (options.isIconOnly === true) {
		return Button(
			h,
			{
				size: size === "default" ? "icon" : size === "sm" ? "icon-sm" : "icon-xs",
				variant: options.variant ?? "outline",
				isDisabled,
				className,
				// TooltipTrigger's `data-slot` overrides Button's.
				slot: "tooltip-trigger",
			},
			[glyph],
		)
			.attrs({
				...busy,
				"aria-label": label,
				"data-base-ui-tooltip-trigger": "",
				...tooltipTrigger(label, { layout: "icon-button" }),
				id: options.triggerId,
			})
			.on("click", options.onRefresh)
	}
	return Button(h, { size, variant: options.variant ?? "outline", isDisabled, className }, [
		glyph,
		h.span.children(label),
	])
		.attrs(busy)
		.on("click", options.onRefresh)
}
