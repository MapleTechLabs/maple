// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	filterChipCountStyles,
	filterChipDotOffStyles,
	filterChipPressedBorderStyles,
	filterChipVariants,
} from "../ui/filter-chip.styles"
import { statusDotVariants } from "../ui/status-dot.styles"

// `FilterChip` (Effect UI): an on/off filter toggle with an optional tone dot and trailing count,
// alone or as a ToggleGroup item, drawn as `../ui/filter-chip` draws it.

/** `../ui/status-dot`'s decorative dot: only the filter chip draws one in this family. */
const StatusDot = <M>(h: Html.H<M>, tone: Tone | "custom", className?: string) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn(statusDotVariants({ tone }), className),
		"data-slot": "status-dot",
	})

export type FilterChipOptions<M> = Readonly<{
	isPressed: boolean
	/** The parent owns the pressed state. */
	onClick: M
	tone?: Tone | undefined
	size?: "xs" | "sm" | undefined
	hasDot?: boolean | undefined
	count?: string | undefined
	className?: string | undefined
	/** `data-slot` when a wrapper renders through it (`TooltipTrigger render={<FilterChip />}`). */
	slot?: string | undefined
}>

/** The toggle `button` (`../ui/toggle`'s `togglePrimitive`): `aria-pressed`, `data-pressed`. */
export const FilterChip = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: FilterChipOptions<M>,
	children: C,
) => {
	const tone = options.tone ?? "neutral"
	return h.button
		.attrs({
			type: "button",
			"aria-pressed": options.isPressed ? "true" : "false",
			class: cn(
				filterChipVariants({ size: options.size }),
				filterChipPressedBorderStyles[tone],
				options.className,
			),
			"data-pressed": options.isPressed ? "" : undefined,
			"data-slot": options.slot ?? "filter-chip",
			tabindex: "0",
		})
		.on("click", options.onClick)
		.children(
			options.hasDot === true &&
				(options.isPressed ? StatusDot(h, tone) : StatusDot(h, "custom", filterChipDotOffStyles)),
			children,
			options.count !== undefined && h.span.class(filterChipCountStyles).children(options.count),
		)
}

/** A ToggleGroup item drawn as a filter chip: its classes and children, for the group to place. */
export type FilterChipItem<M> = Readonly<{
	value: string
	label: string
	className: string
	children: View.Children<M, never>
}>

/** `filterChipItem`: label, optional tone dot, trailing count. */
export const FilterChipItem = <M>(
	h: Html.H<M>,
	options: Readonly<{ value: string; label: string; count: number; tone?: Tone | undefined }>,
): FilterChipItem<M> => ({
	value: options.value,
	label: options.label,
	className: cn(
		filterChipVariants({ size: "xs" }),
		filterChipPressedBorderStyles[options.tone ?? "neutral"],
	),
	children: [
		...(options.tone === undefined ? [] : [StatusDot(h, options.tone)]),
		options.label,
		h.span.class(filterChipCountStyles).children(String(options.count)),
	],
})
