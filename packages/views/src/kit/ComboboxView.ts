// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"
import * as A from "../ui/autocomplete.styles"
import * as C from "../ui/combobox.styles"
import { ChevronExpandYIcon, XmarkIcon } from "../ui/control-icons"
import { inputControlClassName } from "../ui/input.helpers"
import { inputControlChromeStyles, inputControlLayoutStyles } from "../ui/input.styles"
import {
	scrollAreaStyles,
	scrollAreaViewportFadeStyles,
	scrollAreaViewportGutterStyles,
	scrollAreaViewportStyles,
} from "../ui/scroll-area.styles"
import { type ComboboxViewParts, inputId, visibleItems } from "./Combobox"
import { IconTree } from "./IconTree"
import { FocusGuard, isPopupMounted, isPopupOpen, SR_ONLY_STYLE_TEXT, stateAttributes } from "./presence"
import { styleText } from "./style-text"

// The combobox's DOM (Effect UI), as `../ui/combobox-view` draws it: the input or chips field, the
// popup list and the hidden form value, each drawn through a `Combobox`'s parts.

type Slot = "combobox" | "autocomplete"

/** Base UI's visually hidden "Dismiss" button for screen readers, beside the input and the list. */
export const DismissButton = <M>(h: Html.H<M>) =>
	h.span.attrs({
		"aria-label": "Dismiss",
		role: "button",
		style: styleText({
			clipPath: "inset(50%)",
			overflow: "hidden",
			whiteSpace: "nowrap",
			border: "0px",
			padding: "0px",
			width: "1px",
			height: "1px",
			margin: "-1px",
			position: "absolute",
		}),
	})

/** A bare input drawn as the chips input, for a search field atop a trigger's popup: apply `combobox.input`. */
export const ComboboxChipsInput = <M>(
	h: Html.H<M>,
	options: Readonly<{ size?: "sm" | "default" | undefined; className?: string | undefined }>,
) => {
	const size = options.size ?? "default"
	return h.input.attrs({
		"data-size": size,
		class: cn(
			C.comboboxChipsInputStyles,
			size === "sm" ? C.comboboxChipsInputSmStyles : C.comboboxChipsInputDefaultStyles,
			options.className,
		),
	})
}

/** `<input aria-hidden>` Base UI keeps for form submission, after the field. */
export const ComboboxHiddenInput = <M>(h: Html.H<M>, combobox: ComboboxViewParts) =>
	h.input
		.key("hidden-input")
		.attrs({
			"aria-hidden": "true",
			id: `${inputId(combobox.id)}-hidden-input`,
			style: SR_ONLY_STYLE_TEXT,
			tabindex: "-1",
		})
		.value(combobox.mode === "multiple" ? "" : combobox.inputValue)

/** The combobox item indicator: an inline round-capped check, not a pixel glyph. */
const CheckIcon = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			xmlns: "http://www.w3.org/2000/svg",
			width: "24",
			height: "24",
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "2",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"aria-hidden": "true",
		})
		.children(h.path.attrs({ d: "M5.252 12.7 10.2 18.63 18.748 5.37" }))

/** `<ScrollArea scrollFade scrollbarGutter>` around the list, as `../ui/scroll-area` draws it unmeasured. */
const ListScrollArea = <M>(h: Html.H<M>, idPrefix: string, list: View.Content<M>) =>
	h.div
		.attrs({
			class: cn(scrollAreaStyles, undefined),
			role: "presentation",
			style: styleText({
				position: "relative",
				"--scroll-area-corner-height": "0px",
				"--scroll-area-corner-width": "0px",
			}),
		})
		.children(
			h.div
				.attrs({
					class: `${cn(scrollAreaViewportStyles, scrollAreaViewportFadeStyles, scrollAreaViewportGutterStyles)} base-ui-disable-scrollbar`,
					"data-id": `${idPrefix}-viewport`,
					"data-slot": "scroll-area-viewport",
					role: "presentation",
					style: styleText({
						overflow: "scroll",
						"--scroll-area-overflow-x-start": "0px",
						"--scroll-area-overflow-x-end": "0px",
						"--scroll-area-overflow-y-start": "0px",
						"--scroll-area-overflow-y-end": "0px",
					}),
					tabindex: "-1",
				})
				.children(list),
		)

const SLOT_STYLES = {
	combobox: {
		positioner: C.comboboxPositionerStyles,
		frame: C.comboboxPopupFrameStyles,
		popup: C.comboboxPopupStyles,
		empty: C.comboboxEmptyStyles,
		list: C.comboboxListStyles,
	},
	autocomplete: {
		positioner: A.autocompletePositionerStyles,
		frame: A.autocompletePopupSurfaceStyles,
		popup: A.autocompletePopupStyles,
		empty: A.autocompleteEmptyStyles,
		list: A.autocompleteListStyles,
	},
} as const

export type PopupOptions<M> = Readonly<{
	slot: Slot
	items: ReadonlyArray<string>
	emptyText: string
	anchorSelector: string
	positionSelector?: string | undefined
	className?: string | undefined
	/** A `<ComboboxItem>`'s children when they are more than its value. */
	renderItem?: ((value: string) => View.Children<M, never>) | undefined
	isUnfiltered?: boolean | undefined
	/** `<ComboboxContent>` under a `<ComboboxTrigger>`: a dialog popup with its search input on top. */
	trigger?:
		| Readonly<{
				returnFocusId: string
				header: View.Content<M>
				footer?: View.Children<M, never> | undefined
				sideOffset?: number | undefined
		  }>
		| undefined
	/** Classes per list item. */
	itemClassName?: ((value: string) => string | undefined) | undefined
	listClassName?: string | undefined
	/** A custom `filter` already applied: `items` are the matches, empty means "no match". */
	isPrefiltered?: boolean | undefined
	/** `<ComboboxContent positionerClassName>`. */
	positionerClassName?: string | undefined
	/** The id of the popover this list opens from: a press in the list is not outside it. */
	nestedIn?: string | undefined
}>

const ComboboxItem = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	value: string,
	index: number,
	options: PopupOptions<M>,
) => {
	const isSelected = Arr.contains(combobox.selected, value)
	return combobox
		.item(h.div, value, index, "combobox")
		.class(cn(C.comboboxItemStyles, options.itemClassName?.(value)))
		.children(
			isSelected &&
				h.span
					.attrs({
						"aria-hidden": "true",
						class: C.comboboxItemIndicatorStyles,
						"data-selected": "",
					})
					.children(CheckIcon(h)),
			h.div.class(C.comboboxItemTextStyles).children(options.renderItem?.(value) ?? [value]),
		)
}

const AutocompleteItem = <M>(h: Html.H<M>, combobox: ComboboxViewParts, value: string, index: number) =>
	combobox.item(h.div, value, index, "autocomplete").class(cn(A.autocompleteItemStyles)).children(value)

/** `ComboboxPopup` / `AutocompletePopup` with `Empty` and `List` (in a ScrollArea) inside. */
export const ComboboxListPopup = <M>(h: Html.H<M>, combobox: ComboboxViewParts, options: PopupOptions<M>) => {
	const styles = SLOT_STYLES[options.slot]
	const state = stateAttributes(combobox.phase)
	const filtered =
		options.isUnfiltered === true || options.isPrefiltered === true
			? options.items
			: visibleItems({ ...combobox, items: options.items, isUnfiltered: false })
	const isEmpty =
		options.isUnfiltered === true && options.isPrefiltered !== true
			? Str.trim(combobox.query) !== ""
			: filtered.length === 0
	const hasTrigger = options.trigger !== undefined
	return combobox
		.portal(h.div, {
			slot: options.slot,
			anchorSelector: options.anchorSelector,
			positionSelector: options.positionSelector,
			returnFocusId: options.trigger?.returnFocusId,
			sideOffset: options.trigger?.sideOffset,
			nestedIn: options.nestedIn,
		})
		.key(`${combobox.id}-portal`)
		.children(
			h.div
				.attrs({
					class: cn(styles.positioner, options.positionerClassName),
					"data-align": combobox.align,
					...state,
					"data-side": combobox.side,
					"data-slot": `${options.slot}-positioner`,
					role: "presentation",
				})
				.children(
					combobox
						.frame(h.span)
						.attrs({
							class: cn(styles.frame, options.className),
							"data-popup-frame": "",
							...state,
						})
						.children(
							hasTrigger && FocusGuard(h, "inside"),
							h.div
								.attrs({
									class: styles.popup,
									"data-align": combobox.align,
									"data-base-ui-focusable": "",
									...state,
									"data-side": combobox.side,
									"data-slot": `${options.slot}-popup`,
									id: `${combobox.id}-popup`,
									role: hasTrigger ? "dialog" : "presentation",
									tabindex: "-1",
								})
								.children(
									options.trigger?.header,
									h.div
										.attrs({
											"aria-atomic": "true",
											"aria-live": "polite",
											class: styles.empty,
											"data-slot": `${options.slot}-empty`,
											role: "status",
										})
										.children(isEmpty ? options.emptyText : undefined),
									ListScrollArea(
										h,
										`${combobox.id}-scroll`,
										combobox
											.list(h.div, { slot: options.slot, hasOwnSearch: hasTrigger })
											.class(cn(styles.list, options.listClassName))
											.children(
												Arr.map(filtered, (value, index) =>
													options.slot === "combobox"
														? ComboboxItem(h, combobox, value, index, options)
														: AutocompleteItem(h, combobox, value, index),
												),
											),
									),
									options.trigger?.footer ?? [],
								),
							hasTrigger && FocusGuard(h, "inside"),
						),
					!hasTrigger && DismissButton(h),
				),
		)
}

export type ChipsViewInputs<M> = Readonly<{
	items: ReadonlyArray<string>
	/** Omitted when a field label names the input (`ariaLabelledBy`). */
	ariaLabel?: string | undefined
	/** A Base UI `Field`'s label and description ids. */
	ariaLabelledBy?: string | undefined
	ariaDescribedBy?: string | undefined
	placeholder: string
	/** The Empty line. Left out, a list with no item to show stays closed instead of opening on nothing. */
	emptyText?: string | undefined
	className?: string | undefined
	/** `<ComboboxChipsInput size>`: the field is as tall as a control of that size. */
	size?: "sm" | "default" | undefined
	/** The field stays mounted, dimmed and inert, so cards holding several pickers never reflow. */
	isDisabled?: boolean | undefined
	/** A chip's leading media (a member's avatar), before its text. */
	chipLeading?: ((value: string) => View.Content<M>) | undefined
	/** A chip's text when the value is not readable (a member's name for a user id). */
	chipLabel?: ((value: string) => string) | undefined
	/** A list item's children when they are more than its value. */
	renderItem?: ((value: string) => View.Children<M, never>) | undefined
	/** `items` are already filtered by the caller; Empty shows once something is typed. */
	isUnfiltered?: boolean | undefined
}>

/** "Remove checkout", or "Remove Ada Lovelace (user_ada)" when another chip has the same label. */
const removeLabel = (label: string, value: string, isLabelShared: boolean): string =>
	isLabelShared && label !== value ? `Remove ${label} (${value})` : `Remove ${label}`

/** Base UI hides the chips from assistive tech while the list is open. */
const Chip = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	value: string,
	isOpen: boolean,
	inputs: ChipsViewInputs<M>,
	isLabelShared: boolean,
) => {
	const label = inputs.chipLabel?.(value) ?? value
	return h.div
		.key(`chip-${value}`)
		.attrs({
			"aria-hidden": isOpen ? "true" : undefined,
			class: cn(C.comboboxChipStyles),
			"data-slot": "combobox-chip",
			tabindex: "-1",
		})
		.children(
			inputs.chipLeading?.(value),
			h.span.attrs({ class: C.comboboxChipTextStyles, title: label }).children(label),
			combobox
				.removeChip(h.button, value)
				.attrs({
					"aria-disabled": "false",
					// Named for its chip, so a screen reader can tell several remove buttons apart.
					"aria-label": removeLabel(label, value, isLabelShared),
					class: C.comboboxChipRemoveStyles,
					"data-slot": "combobox-chip-remove",
					tabindex: "-1",
					type: "button",
				})
				.children(IconTree(h, XmarkIcon, "XmarkIcon")),
		)
}

/**
 * `<Combobox multiple>` with `ComboboxChips`: chips for the selection, then the chips input; while
 * open, the hidden input and the list follow. The parts in order, for the caller to place.
 */
export const ComboboxChipsView = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	inputs: ChipsViewInputs<M>,
): View.Children<M, never> => {
	const chipsSelector = `[data-slot=combobox-chips]:has(> #${inputId(combobox.id)})`
	const listed =
		inputs.isUnfiltered === true
			? inputs.items
			: visibleItems({ ...combobox, items: inputs.items, isUnfiltered: false })
	// No Empty line and no item: the field reads closed, whatever opened it.
	const hasList = inputs.emptyText !== undefined || listed.length > 0
	const isOpen = hasList && isPopupMounted(combobox.phase)
	const isDisabled = inputs.isDisabled ?? false
	const labelOf = (value: string) => inputs.chipLabel?.(value) ?? value
	const chips = h.div
		.key("chips")
		.attrs({
			"aria-disabled": isDisabled ? "true" : undefined,
			class: cn(
				C.comboboxChipsStyles,
				isDisabled && "pointer-events-none opacity-64",
				inputs.className,
			),
			"data-slot": "combobox-chips",
			// Base UI's chips are a toolbar once there is a chip to move between.
			role: combobox.selected.length === 0 ? undefined : "toolbar",
		})
		.children(
			Arr.map(combobox.selected, (value) =>
				Chip(
					h,
					combobox,
					value,
					isOpen,
					inputs,
					Arr.some(
						combobox.selected,
						(other) => other !== value && labelOf(other) === labelOf(value),
					),
				),
			),
			isOpen && DismissButton(h),
			combobox
				.input(h.input, {
					slot: "combobox-chips-input",
					ariaLabel: inputs.ariaLabel,
					placeholder: inputs.placeholder,
					readsClosed: !hasList,
				})
				.attrs({
					class: cn(
						C.comboboxChipsInputStyles,
						inputs.size === "sm"
							? C.comboboxChipsInputSmStyles
							: C.comboboxChipsInputDefaultStyles,
					),
					"data-size": inputs.size ?? "default",
					"aria-labelledby": inputs.ariaLabelledBy,
					"aria-describedby": inputs.ariaDescribedBy,
				})
				.disabled(isDisabled),
		)
	return [
		chips,
		ComboboxHiddenInput(h, combobox),
		isOpen &&
			ComboboxListPopup(h, combobox, {
				slot: "combobox",
				items: inputs.items,
				emptyText: inputs.emptyText ?? "",
				anchorSelector: chipsSelector,
				isUnfiltered: inputs.isUnfiltered,
				renderItem: inputs.renderItem,
			}),
	]
}

export type SingleViewInputs<M> = Readonly<{
	items: ReadonlyArray<string>
	/** Omitted when the input has no `aria-label`. */
	ariaLabel?: string | undefined
	placeholder: string
	emptyText: string
	startAddon?: View.Content<M> | undefined
	size?: "sm" | "default" | undefined
	/** `<ComboboxInput showTrigger={false}>` drops the chevron button. */
	showTrigger?: boolean | undefined
	renderItem?: ((value: string) => View.Children<M, never>) | undefined
	/** A `<Combobox>` without `items`: the list keeps every item, and reports Empty once something is typed. */
	isUnfiltered?: boolean | undefined
	/** Place the popup under the input instead of the input group. */
	anchorsInput?: boolean | undefined
	/** Lands on the input-control span. */
	className?: string | undefined
}>

export type InputFieldOptions<M> = Pick<
	SingleViewInputs<M>,
	"ariaLabel" | "placeholder" | "startAddon" | "size" | "showTrigger" | "className"
> &
	Readonly<{
		/** Inside a trigger's popup the input carries no dismiss button of its own. */
		hasDismiss?: boolean | undefined
	}>

/** The trigger button with its chevron. */
const TriggerButton = <M>(h: Html.H<M>, combobox: ComboboxViewParts, size: "sm" | "default") =>
	combobox
		.trigger(h.button)
		.attrs({
			class: cn(
				C.comboboxTriggerStyles,
				size === "sm" ? C.comboboxTriggerSmStyles : C.comboboxTriggerDefaultStyles,
			),
			tabindex: "-1",
		})
		.children(
			h.span
				.attrs({ "aria-hidden": "true", "data-slot": "combobox-icon" })
				.children(IconTree(h, ChevronExpandYIcon, "ChevronExpandYIcon")),
		)

/** `<ComboboxInput startAddon>`: the input group, also the search field atop a trigger's popup. */
export const ComboboxInputField = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	inputs: InputFieldOptions<M>,
) => {
	const hasAddon = inputs.startAddon !== undefined
	const size = inputs.size ?? "default"
	return h.div
		.key("input-group")
		.attrs({ class: C.comboboxInputGroupStyles, "data-slot": "combobox-input-group", role: "group" })
		.children(
			inputs.startAddon !== undefined &&
				h.div
					.attrs({
						"aria-hidden": "true",
						class: C.comboboxStartAddonStyles,
						"data-slot": "combobox-start-addon",
					})
					.children(inputs.startAddon),
			// `ComboboxInput` renders its dismiss button before itself while open (`focusManagerModal`).
			isPopupOpen(combobox.phase) && inputs.hasDismiss !== false && DismissButton(h),
			h.span
				.attrs({
					class: cn(
						inputControlLayoutStyles,
						inputControlChromeStyles,
						`${C.comboboxInputControlStyles} ${cn(hasAddon && C.comboboxInputStartAddonStyles, size === "sm" ? C.comboboxInputSmStyles : C.comboboxInputDefaultStyles)}`,
						inputs.className,
					),
					"data-size": size,
					"data-slot": "input-control",
				})
				.children(
					combobox
						.input(h.input, {
							slot: "combobox-input",
							ariaLabel: inputs.ariaLabel,
							placeholder: inputs.placeholder,
						})
						.class(inputControlClassName(size)),
				),
			inputs.showTrigger !== false && TriggerButton(h, combobox, size),
		)
}

/** `<Combobox>` with `<ComboboxInput startAddon>`: the input group, then the hidden input and the list. */
export const ComboboxView = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	inputs: SingleViewInputs<M>,
): Readonly<{ field: View.Content<M>; rest: View.Children<M, never> }> => ({
	field: ComboboxInputField(h, combobox, inputs),
	rest: [
		ComboboxHiddenInput(h, combobox),
		isPopupMounted(combobox.phase) &&
			ComboboxListPopup(h, combobox, {
				slot: "combobox",
				items: inputs.items,
				emptyText: inputs.emptyText,
				anchorSelector: `[data-slot=combobox-input-group]:has(#${inputId(combobox.id)})`,
				positionSelector: inputs.anchorsInput === true ? `#${inputId(combobox.id)}` : undefined,
				renderItem: inputs.renderItem,
				isUnfiltered: inputs.isUnfiltered,
			}),
	],
})
