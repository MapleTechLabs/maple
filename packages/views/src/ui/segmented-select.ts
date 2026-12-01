import { cn } from "@maple/ui/lib/utils"
import { toggleVariants } from "./toggle.styles"
import {
	toggleGroupHorizontalStyles,
	toggleGroupStandaloneStyles,
	toggleGroupStyles,
	toggleGroupTrackStyles,
} from "./toggle-group.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { icon } from "./icon"
import { lockedControl } from "./locked-control"
import { segmentItemHeight, togglePrimitive } from "./toggle"
import { Array as Arr } from "effect"

// Segmented selects: outline toggles in a row, one value or several.

export type MultiSegmentedOption<T extends string> = Readonly<{
	value: T
	label: Html | string
	/** The option's accessible name (the value when the label is not text). */
	ariaLabel: string
	icon?: Html
	isDisabled?: boolean
}>

export const MULTI_SELECTED_ITEM =
	"border-primary-a4 data-pressed:border-primary-a4 data-pressed:bg-primary-a2 data-pressed:text-foreground hover:bg-primary-a2 active:bg-primary-a2 dark:hover:bg-primary-a2 dark:active:bg-primary-a2"

export const MULTI_ICON_SLOT = "flex size-3.5 shrink-0 items-center justify-center"

export const SEGMENT_LABEL =
	"inline-flex flex-col after:invisible after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]"

export const SEGMENT_ITEM =
	"data-pressed:border-transparent data-pressed:bg-transparent data-pressed:shadow-none dark:data-pressed:bg-transparent"

export const SEGMENT_PILL =
	"-z-10 absolute inset-0 rounded-md border border-border-raised bg-background shadow-raised dark:bg-input"

/** Standalone outline toggles; a pressed one swaps its icon for a check. */
export const multiSegmentedSelect = <T extends string, M>(
	h: HtmlBuilder<M>,
	config: Readonly<{
		options: ReadonlyArray<MultiSegmentedOption<T>>
		value: ReadonlyArray<T>
		onToggle: (value: T) => M
		size?: "sm" | "default"
		ariaLabel?: string
		isDisabled?: boolean
		className?: string
	}>,
): Html => {
	const size = config.size ?? "default"
	const isDisabled = config.isDisabled ?? false
	return h.div(
		[
			...(config.ariaLabel === undefined ? [] : [h.AriaLabel(config.ariaLabel)]),
			h.Class(
				cn(
					toggleGroupStyles,
					toggleGroupHorizontalStyles,
					toggleGroupStandaloneStyles,
					config.className,
				),
			),
			...(isDisabled ? [h.DataAttribute("disabled", "")] : []),
			h.DataAttribute("multiple", ""),
			h.DataAttribute("orientation", "horizontal"),
			h.DataAttribute("size", size),
			h.DataAttribute("slot", "toggle-group"),
			h.DataAttribute("variant", "outline"),
			h.Role("group"),
		],
		Arr.map(config.options, (option) => {
			const isSelected = config.value.includes(option.value)
			const isOptionDisabled = isDisabled || (option.isDisabled ?? false)
			return togglePrimitive(
				h,
				{
					isPressed: isSelected,
					isDisabled: isOptionDisabled,
					onClick: config.onToggle(option.value),
					className: cn(
						toggleVariants({
							size,
							variant: "outline",
							className: cn(isSelected && MULTI_SELECTED_ITEM),
						}),
					),
					slot: "toggle",
					// No arrow-key roving: every enabled option is its own tab stop.
					tabIndex: isOptionDisabled ? -1 : 0,
					attributes: [
						h.AriaDisabled(isOptionDisabled),
						h.AriaLabel(option.ariaLabel),
						h.DataAttribute("size", size),
						h.DataAttribute("variant", "outline"),
					],
				},
				[
					...(option.icon !== undefined || isSelected
						? [
								h.span(
									[h.Class(MULTI_ICON_SLOT)],
									[
										isSelected
											? icon(h, "CheckIcon", {
													className: "size-3.5 text-primary",
												})
											: (option.icon ?? h.empty),
									],
								),
							]
						: []),
					option.label,
				],
			)
		}),
	)
}

// The segmented select: an `outline`
// ToggleGroup track with one raised pill. Stateless: the value is the caller's (often the URL).
// TODO(motion): slide the pill between items; it jumps.

/** An icon-only option passes `label: ""`, its `icon` and an `ariaLabel`. */
export type SegmentedOption<T extends string> = Readonly<{
	value: T
	label: string
	icon?: Html
	ariaLabel?: string
	/** `disabled`: shown, not selectable. */
	isDisabled?: boolean
	/** Why the viewer may not pick it: disabled, with this as its tooltip. */
	lockedReason?: string
}>

export type SegmentedSelectConfig<T extends string, M> = Readonly<{
	options: ReadonlyArray<SegmentedOption<T>>
	value: T
	onChange: (value: T) => M
	/** `lg` keeps each segment at least as tall as a small button, for a choice in a form. */
	size?: "xs" | "sm" | "default" | "lg"
	ariaLabel?: string
	className?: string
	/** Every option shown and none selectable, while the form the choice belongs to saves. */
	isDisabled?: boolean
}>

export const XS_ITEM = "text-2xs sm:text-2xs"

/** The label, as wide as its selected (medium) weight, so picking an option never moves the others. */
const segmentLabel = <M>(h: HtmlBuilder<M>, label: string): Html =>
	h.span([h.DataAttribute("label", label), h.Class(SEGMENT_LABEL)], [label])

export const segmentedSelect = <T extends string, M>(
	h: HtmlBuilder<M>,
	config: SegmentedSelectConfig<T, M>,
): Html => {
	const size = config.size ?? "default"
	const groupSize = size === "xs" ? "sm" : size
	return h.div(
		[
			h.Role("group"),
			...(config.ariaLabel === undefined ? [] : [h.AriaLabel(config.ariaLabel)]),
			h.Class(
				cn(toggleGroupStyles, toggleGroupHorizontalStyles, toggleGroupTrackStyles, config.className),
			),
			h.DataAttribute("orientation", "horizontal"),
			h.DataAttribute("size", groupSize),
			h.DataAttribute("slot", "toggle-group"),
			h.DataAttribute("variant", "outline"),
		],
		Arr.map(config.options, (option) => {
			const isSelected = option.value === config.value
			const isDisabled =
				(config.isDisabled ?? false) ||
				(option.isDisabled ?? false) ||
				option.lockedReason !== undefined
			const toggle = togglePrimitive(
				h,
				{
					isPressed: isSelected,
					isDisabled,
					onClick: config.onChange(option.value),
					className: cn(
						toggleVariants({
							size: groupSize,
							variant: "segment",
							className: cn(
								// `isolate` keeps the -z-10 pill above the track's tint instead of behind it.
								"relative isolate",
								segmentItemHeight[size],
								size === "xs" && XS_ITEM,
								SEGMENT_ITEM,
							),
						}),
					),
					slot: "toggle",
					// Stateless, so no arrow-key roving: every enabled option is its own tab stop.
					tabIndex: isDisabled ? -1 : 0,
					attributes: [
						h.AriaDisabled(isDisabled),
						h.AriaLabel(option.ariaLabel ?? option.label),
						h.DataAttribute("size", groupSize),
						h.DataAttribute("variant", "segment"),
					],
				},
				[
					...(isSelected
						? [h.span([h.AriaHidden(true), h.Class(SEGMENT_PILL), h.Style({ opacity: "1" })], [])]
						: []),
					...(option.icon === undefined ? [] : [option.icon]),
					...(option.label === "" ? [] : [segmentLabel(h, option.label)]),
				],
			)
			return option.lockedReason === undefined ? toggle : lockedControl(h, option.lockedReason, toggle)
		}),
	)
}
