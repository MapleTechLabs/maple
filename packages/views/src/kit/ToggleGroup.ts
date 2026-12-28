import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { segmentItemHeight } from "./toggle.helpers"
import { arrowTarget } from "./toggle-group.helpers"
import {
	toggleGroupConnectedStyles,
	toggleGroupHorizontalStyles,
	toggleGroupStandaloneStyles,
	toggleGroupStyles,
	toggleGroupTrackStyles,
} from "./toggle-group.styles"
import { toggleVariants } from "./toggle.styles"
import { TogglePrimitive } from "./Toggle"

// `ToggleGroup` (Effect UI): pressed values and a roving tab stop, as `../ui/toggle-group`. The
// owner keeps `values` and `highlightedIndex`: a click asks `onClick` (fold it with
// `toggledValues`), an arrow key asks `onArrow` for the new tab stop, which the owner focuses
// with `focusToggleGroupItem`. Space and Enter press through the native button.

/** Each item's ref, `.at(label).at(index)`. */
export const ToggleGroupItemRef = Html.ref("ToggleGroupItem", "button")

/** Focuses item `index` of the group labelled `label`, then sends `message`. */
export const focusToggleGroupItem = <M>(label: string, index: number, message: M) =>
	HtmlCommand.focus(ToggleGroupItemRef.at(label).at(index), () => message)

/** The pressed values after a click on `value`: one at most, or any number with `isMultiple`. */
export const toggledValues = (
	values: ReadonlyArray<string>,
	value: string,
	isMultiple: boolean,
): ReadonlyArray<string> => {
	const isPressed = Arr.contains(values, value)
	if (isMultiple) return isPressed ? Arr.filter(values, (v) => v !== value) : Arr.append(values, value)
	return isPressed ? [] : [value]
}

/** `children` replaces the plain label (a dot and a count); `className` is the item's own. */
export type ToggleGroupItem<M> = Readonly<{
	value: string
	label: string
	children?: View.Children<M, never> | undefined
	className?: string | undefined
}>

export type ToggleGroupConfig<M> = Readonly<{
	label: string
	isMultiple?: boolean | undefined
	values: ReadonlyArray<string>
	/** The one tab stop; null keeps every item one, for an owner that does not move focus on arrows. */
	highlightedIndex: number | null
	onClick: (value: string, index: number) => M
	onArrow: (index: number) => M
	items: ReadonlyArray<ToggleGroupItem<M>>
	variant?: "default" | "outline" | undefined
	size?: "xs" | "sm" | "default" | "lg" | undefined
	isConnected?: boolean | undefined
	/** Classes on every item. */
	itemClassName?: string | undefined
	className?: string | undefined
}>

/** The toggle group and its items, horizontal. */
export const ToggleGroup = <M>(h: Html.H<M>, config: ToggleGroupConfig<M>) => {
	const variant = config.variant ?? "default"
	const size = config.size ?? "default"
	const isConnected = config.isConnected ?? true
	const isSegmented = isConnected && variant !== "default"
	// Inside a track an `outline` item drops its own frame and becomes a segment.
	const itemVariant = isConnected && variant === "outline" ? "segment" : variant
	const trackStyles = isSegmented
		? toggleGroupTrackStyles
		: isConnected
			? toggleGroupConnectedStyles
			: toggleGroupStandaloneStyles
	const count = config.items.length
	return h.div
		.attrs({
			role: "group",
			// An empty label is a group with no accessible name.
			"aria-label": config.label === "" ? undefined : config.label,
			class: cn(toggleGroupStyles, toggleGroupHorizontalStyles, trackStyles, config.className),
			"data-multiple": config.isMultiple === true ? "" : undefined,
			"data-orientation": "horizontal",
			"data-size": size,
			"data-slot": "toggle-group",
			"data-variant": variant,
		})
		.children(
			Arr.map(config.items, (item, index) =>
				TogglePrimitive(
					h,
					{
						isPressed: Arr.contains(config.values, item.value),
						onClick: config.onClick(item.value, index),
						className: cn(
							toggleVariants({ size, variant: itemVariant }),
							isSegmented && segmentItemHeight[size],
							item.className,
							config.itemClassName,
						),
						slot: "toggle",
						tabIndex:
							config.highlightedIndex === null || index === config.highlightedIndex ? 0 : -1,
					},
					item.children ?? [item.label],
				)
					.ref(ToggleGroupItemRef.at(config.label).at(index))
					.attrs({ "aria-disabled": "false", "data-size": size, "data-variant": itemVariant })
					.on(
						"keydown",
						({ key }) =>
							Option.getOrUndefined(Option.map(arrowTarget(key, index, count), config.onArrow)),
						{ preventDefault: true },
					),
			),
		)
}

/** One item of a `ControlledToggleGroup`. */
export type ControlledToggleGroupItem<M> = Readonly<{
	isPressed: boolean
	onClick: M
	children: View.Children<M, never>
}>

/**
 * A connected `<ToggleGroup>` with no arrow-key roving (a tab strip of toggles), so every item
 * stays a tab stop.
 */
export const ControlledToggleGroup = <M>(
	h: Html.H<M>,
	config: Readonly<{
		label: string
		items: ReadonlyArray<ControlledToggleGroupItem<M>>
		size?: "xs" | "sm" | "default" | "lg" | undefined
		className?: string | undefined
		itemClassName?: string | undefined
	}>,
) => {
	const size = config.size ?? "default"
	return h.div
		.attrs({
			role: "group",
			"aria-label": config.label,
			class: cn(
				toggleGroupStyles,
				toggleGroupHorizontalStyles,
				toggleGroupConnectedStyles,
				config.className,
			),
			"data-orientation": "horizontal",
			"data-size": size,
			"data-slot": "toggle-group",
			"data-variant": "default",
		})
		.children(
			Arr.map(config.items, (item) =>
				TogglePrimitive(
					h,
					{
						isPressed: item.isPressed,
						onClick: item.onClick,
						className: cn(toggleVariants({ size, variant: "default" }), config.itemClassName),
						slot: "toggle",
					},
					item.children,
				).attrs({ "aria-disabled": "false", "data-size": size, "data-variant": "default" }),
			),
		)
}
