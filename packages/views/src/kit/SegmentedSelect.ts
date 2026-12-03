// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import {
	MULTI_ICON_SLOT,
	MULTI_SELECTED_ITEM,
	SEGMENT_ITEM,
	SEGMENT_LABEL,
	SEGMENT_PILL,
	XS_ITEM,
} from "../ui/segmented-select.helpers"
import { segmentItemHeight } from "../ui/toggle.helpers"
import {
	toggleGroupHorizontalStyles,
	toggleGroupStandaloneStyles,
	toggleGroupStyles,
	toggleGroupTrackStyles,
} from "../ui/toggle-group.styles"
import { toggleVariants } from "../ui/toggle.styles"
import { Icon } from "./Icon"
import { LockedControl } from "./LockedControl"
import { styleText } from "./style-text"
import { TogglePrimitive } from "./Toggle"

// Segmented selects (Effect UI), as `../ui/segmented-select`: outline toggles in a row, one value
// or several. Stateless: the value is the caller's (often the URL).

export type MultiSegmentedOption<T extends string, M> = Readonly<{
	value: T
	label: View.Content<M> | string
	/** The option's accessible name (the value when the label is not text). */
	ariaLabel: string
	icon?: View.Content<M> | undefined
	isDisabled?: boolean | undefined
}>

/** Standalone outline toggles; a pressed one swaps its icon for a check. */
export const MultiSegmentedSelect = <T extends string, M>(
	h: Html.H<M>,
	config: Readonly<{
		options: ReadonlyArray<MultiSegmentedOption<T, M>>
		value: ReadonlyArray<T>
		onToggle: (value: T) => M
		size?: "sm" | "default" | undefined
		ariaLabel?: string | undefined
		isDisabled?: boolean | undefined
		className?: string | undefined
	}>,
) => {
	const size = config.size ?? "default"
	const isDisabled = config.isDisabled ?? false
	return h.div
		.attrs({
			"aria-label": config.ariaLabel,
			class: cn(
				toggleGroupStyles,
				toggleGroupHorizontalStyles,
				toggleGroupStandaloneStyles,
				config.className,
			),
			"data-disabled": isDisabled ? "" : undefined,
			"data-multiple": "",
			"data-orientation": "horizontal",
			"data-size": size,
			"data-slot": "toggle-group",
			"data-variant": "outline",
			role: "group",
		})
		.children(
			Arr.map(config.options, (option) => {
				const isSelected = Arr.contains(config.value, option.value)
				const isOptionDisabled = isDisabled || (option.isDisabled ?? false)
				return TogglePrimitive(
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
					},
					[
						(option.icon !== undefined || isSelected) &&
							h.span
								.class(MULTI_ICON_SLOT)
								.children(
									isSelected
										? Icon(h, "CheckIcon", { className: "size-3.5 text-primary" })
										: option.icon,
								),
						option.label,
					],
				).attrs({
					"aria-disabled": isOptionDisabled ? "true" : "false",
					"aria-label": option.ariaLabel,
					"data-size": size,
					"data-variant": "outline",
				})
			}),
		)
}

/** An icon-only option passes `label: ""`, its `icon` and an `ariaLabel`. */
export type SegmentedOption<T extends string, M> = Readonly<{
	value: T
	label: string
	icon?: View.Content<M> | undefined
	ariaLabel?: string | undefined
	/** `disabled`: shown, not selectable. */
	isDisabled?: boolean | undefined
	/** Why the viewer may not pick it: disabled, with this as its tooltip. */
	lockedReason?: string | undefined
}>

export type SegmentedSelectConfig<T extends string, M> = Readonly<{
	options: ReadonlyArray<SegmentedOption<T, M>>
	value: T
	onChange: (value: T) => M
	/** `lg` keeps each segment at least as tall as a small button, for a choice in a form. */
	size?: "xs" | "sm" | "default" | "lg" | undefined
	ariaLabel?: string | undefined
	className?: string | undefined
	/** Every option shown and none selectable, while the form the choice belongs to saves. */
	isDisabled?: boolean | undefined
}>

/** The label, as wide as its selected (medium) weight, so picking an option never moves the others. */
const SegmentLabel = <M>(h: Html.H<M>, label: string) =>
	h.span.attrs({ "data-label": label, class: SEGMENT_LABEL }).children(label)

/** An `outline` ToggleGroup track with one raised pill. */
export const SegmentedSelect = <T extends string, M>(h: Html.H<M>, config: SegmentedSelectConfig<T, M>) => {
	const size = config.size ?? "default"
	const groupSize = size === "xs" ? "sm" : size
	return h.div
		.attrs({
			role: "group",
			"aria-label": config.ariaLabel,
			class: cn(
				toggleGroupStyles,
				toggleGroupHorizontalStyles,
				toggleGroupTrackStyles,
				config.className,
			),
			"data-orientation": "horizontal",
			"data-size": groupSize,
			"data-slot": "toggle-group",
			"data-variant": "outline",
		})
		.children(
			Arr.map(config.options, (option) => {
				const isSelected = option.value === config.value
				const isDisabled =
					(config.isDisabled ?? false) ||
					(option.isDisabled ?? false) ||
					option.lockedReason !== undefined
				const toggle = TogglePrimitive(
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
					},
					[
						isSelected &&
							h.span.attrs({
								"aria-hidden": "true",
								class: SEGMENT_PILL,
								style: styleText({ opacity: "1" }),
							}),
						option.icon,
						option.label !== "" && SegmentLabel(h, option.label),
					],
				).attrs({
					"aria-disabled": isDisabled ? "true" : "false",
					"aria-label": option.ariaLabel ?? option.label,
					"data-size": groupSize,
					"data-variant": "segment",
				})
				return option.lockedReason === undefined
					? toggle
					: LockedControl(h, option.lockedReason, toggle)
			}),
		)
}
