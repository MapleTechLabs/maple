// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { triggerIdOf } from "../ui/combobox-picker.helpers"
import { Button } from "./Button"
import type { ComboboxViewParts } from "./Combobox"
import { ComboboxChipsInput, ComboboxListPopup } from "./ComboboxView"
import { Icon } from "./Icon"
import { isPopupMounted, isPopupOpen } from "./presence"
import { tooltipTrigger } from "./TooltipTrigger"

// `ComboboxPicker` (Effect UI), drawn as `../ui/combobox-picker` draws it: a button showing the
// current pick that opens a searchable list, the search input on top. Its `Combobox` takes
// `isUnfiltered: true` and the caller matches `items` to the search (`ChangedInput`) itself.

export { triggerIdOf } from "../ui/combobox-picker.helpers"

export type ComboboxPickerInputs<M> = Readonly<{
	/** The list for the current search, in order. */
	items: ReadonlyArray<string>
	ariaLabel: string
	searchPlaceholder: string
	emptyText: string
	/** The trigger's label: the pick, or a prompt drawn muted with `isPlaceholder`. */
	trigger: View.Children<M, never>
	isPlaceholder?: boolean | undefined
	/** The trigger's tooltip, for a pick the trigger shows shortened. */
	tooltip?: string | undefined
	renderItem?: ((value: string) => View.Children<M, never>) | undefined
	itemClassName?: ((value: string) => string | undefined) | undefined
	triggerClassName?: string | undefined
	/** The trigger's size; `default` matches a Select beside it. */
	triggerSize?: "sm" | "default" | undefined
	/** The list's width: its own (`fixed`, the default) or the trigger's, for a picker filling a form field. */
	popupWidth?: "fixed" | "trigger" | undefined
}>

/** The trigger and, while open, the list portal: the parts in order, for the caller to place. */
export const ComboboxPickerView = <M>(
	h: Html.H<M>,
	combobox: ComboboxViewParts,
	inputs: ComboboxPickerInputs<M>,
): View.Children<M, never> => {
	const triggerId = triggerIdOf(combobox.id)
	const isOpen = isPopupOpen(combobox.phase)
	const trigger = combobox
		.pickerTrigger(
			Button(
				h,
				{
					variant: "outline",
					size: inputs.triggerSize ?? "default",
					className: cn("min-w-0 max-w-full justify-between font-normal", inputs.triggerClassName),
					slot: "combobox-trigger",
				},
				[
					h.span
						.class(
							cn("min-w-0 truncate", inputs.isPlaceholder === true && "text-foreground-subtle"),
						)
						.children(inputs.trigger),
					Icon(h, "ChevronExpandYIcon", {
						className: "-me-1 size-4 shrink-0 text-muted-foreground sm:size-3.5",
					}),
				],
			),
		)
		.attrs({ "aria-label": inputs.ariaLabel })
		// Hidden while its own list is open, which would cover it.
		.attrs(inputs.tooltip === undefined || isOpen ? {} : tooltipTrigger(inputs.tooltip))
	const header = h.div.class("flex items-center gap-2 border-b border-border-subtle px-3").children(
		Icon(h, "MagnifierIcon", { className: "size-3.5 shrink-0 text-foreground-subtle" }),
		combobox
			.input(ComboboxChipsInput(h, { size: "sm", className: "h-9 w-full ps-0 text-base sm:text-xs" }), {
				slot: "combobox-chips-input",
				ariaLabel: `Search ${inputs.ariaLabel}`,
				placeholder: inputs.searchPlaceholder,
				showsQuery: true,
			})
			.attrs({ autofocus: "" }),
	)
	return [
		trigger,
		isPopupMounted(combobox.phase) &&
			ComboboxListPopup(h, combobox, {
				slot: "combobox",
				items: inputs.items,
				isPrefiltered: true,
				emptyText: inputs.emptyText,
				anchorSelector: `#${triggerId}`,
				className: cn(
					inputs.popupWidth === "trigger" ? "w-(--anchor-width)" : "w-90",
					"max-w-[calc(100vw-2rem)] overflow-hidden",
				),
				listClassName: "max-h-72 overflow-y-auto p-1 scroll-py-1",
				itemClassName: (value) => cn("min-h-7 text-xs", inputs.itemClassName?.(value)),
				renderItem: inputs.renderItem,
				trigger: { returnFocusId: triggerId, header },
			}),
	]
}
