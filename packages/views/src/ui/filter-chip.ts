import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	filterChipCountStyles,
	filterChipDotOffStyles,
	filterChipPressedBorderStyles,
	filterChipVariants,
} from "./filter-chip.styles"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { statusDot } from "./status-dot"
import { togglePrimitive } from "./toggle"
import type { ToggleGroupItem } from "./toggle-group"

// `FilterChip`: an on/off filter toggle with an optional tone dot and trailing count, alone or as a
// ToggleGroup item.

export type FilterChipOptions<Message> = Readonly<{
	isPressed: boolean
	/** The parent owns the pressed state. */
	onClick: Message
	tone?: Tone | undefined
	size?: "xs" | "sm" | undefined
	hasDot?: boolean | undefined
	count?: string | undefined
	className?: string | undefined
	/** `data-slot` when a wrapper renders through it (`TooltipTrigger render={<FilterChip />}`). */
	slot?: string | undefined
	attributes?: ReadonlyArray<Attribute<Message> | ChildAttribute> | undefined
}>

/** An on/off filter toggle with an optional tone dot and trailing count. */
export const filterChip = <Message>(
	h: HtmlBuilder<Message>,
	options: FilterChipOptions<Message>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const tone = options.tone ?? "neutral"
	return togglePrimitive(
		h,
		{
			isPressed: options.isPressed,
			onClick: options.onClick,
			className: cn(
				filterChipVariants({ size: options.size }),
				filterChipPressedBorderStyles[tone],
				options.className,
			),
			slot: options.slot ?? "filter-chip",
			attributes: options.attributes,
		},
		[
			...(options.hasDot === true
				? [
						options.isPressed
							? statusDot(h, { tone })
							: statusDot(h, { tone: "custom", className: filterChipDotOffStyles }),
					]
				: []),
			...children,
			...(options.count === undefined
				? []
				: [h.span([h.Class(filterChipCountStyles)], [options.count])]),
		],
	)
}

/** A ToggleGroup item drawn as a `filterChip`: label, optional tone dot, trailing count. */
export const filterChipItem = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ value: string; label: string; count: number; tone?: Tone | undefined }>,
): ToggleGroupItem => ({
	value: options.value,
	label: options.label,
	className: cn(
		filterChipVariants({ size: "xs" }),
		filterChipPressedBorderStyles[options.tone ?? "neutral"],
	),
	children: [
		...(options.tone === undefined ? [] : [statusDot(h, { tone: options.tone })]),
		options.label,
		h.span([h.Class(filterChipCountStyles)], [String(options.count)]),
	],
})
