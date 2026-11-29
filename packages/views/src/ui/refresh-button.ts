import { cn } from "@maple/ui/lib/utils"
import { refreshButtonIconPendingStyles, refreshButtonIconStyles } from "./refresh-button.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "./button"
import { icon } from "./icon"
import { tooltipTrigger } from "./tooltip-host"

// `RefreshButton`: a refresh button whose icon spins and which disables while the reload is pending.

export type RefreshButtonOptions<Message> = Readonly<{
	onRefresh: Message
	isPending?: boolean
	isIconOnly?: boolean
	label?: string
	size?: "xs" | "sm" | "default"
	variant?: "default" | "secondary" | "outline" | "ghost"
	isDisabled?: boolean
	/** Keeps the slot but hides the button, e.g. while a failure card offers its own retry. */
	isHidden?: boolean
	className?: string
	/** Base UI's `useId` for the tooltip trigger of the icon-only form. */
	triggerId?: string
}>

/** A refresh button: the icon spins while pending and the button disables. */
export const refreshButton = <Message>(
	h: HtmlBuilder<Message>,
	options: RefreshButtonOptions<Message>,
): Html => {
	const isPending = options.isPending ?? false
	const label = options.label ?? "Refresh"
	const size = options.size ?? "sm"
	const glyph = icon(h, "ArrowRotateAnticlockwiseIcon", {
		className: cn(refreshButtonIconStyles, isPending && refreshButtonIconPendingStyles),
	})
	const common = [...(isPending ? [h.AriaBusy(true)] : []), h.OnClick(options.onRefresh)]
	const isHidden = options.isHidden ?? false
	const isDisabled = (options.isDisabled ?? false) || isPending || isHidden
	const className = cn(options.className, isHidden && "invisible")
	if (options.isIconOnly === true) {
		return button(
			h,
			{
				size: size === "default" ? "icon" : size === "sm" ? "icon-sm" : "icon-xs",
				variant: options.variant ?? "outline",
				isDisabled,
				className,
				// TooltipTrigger's `data-slot` overrides Button's.
				slot: "tooltip-trigger",
				attributes: [
					...common,
					h.AriaLabel(label),
					h.DataAttribute("base-ui-tooltip-trigger", ""),
					...tooltipTrigger(h, label, { layout: "icon-button" }),
					...(options.triggerId === undefined ? [] : [h.Id(options.triggerId)]),
				],
			},
			[glyph],
		)
	}
	return button(
		h,
		{
			size,
			variant: options.variant ?? "outline",
			isDisabled,
			className,
			attributes: common,
		},
		[glyph, h.span([], [label])],
	)
}
