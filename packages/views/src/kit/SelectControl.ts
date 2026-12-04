// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `SelectControl` (Effect UI): a form select in one call, the kit's `Select` with its view, for
 * forms and toolbars that pick one value from a plain list. A label points at it with
 * `selectControlId(id)` (the trigger), or names it with `labelledBy` / `ariaLabel`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Array as Arr } from "effect"
import { triggerId } from "../ui/overlay/popup-state.helpers"
import { optionsOf, Select, type SelectEntry, type SelectOption, SelectView } from "./Select"

export type SelectControlOptions<M> = Readonly<{
	/** The element ids' stem and the instance's key: unique on the page. */
	id: string
	/** Controlled: the caller's model holds the value and updates it from `onChange`. */
	value: string
	entries: ReadonlyArray<SelectEntry>
	onChange: (value: string) => M | undefined
	size?: "sm" | "default" | "lg" | undefined
	/** On the trigger: its width (`w-40`, `w-full`). */
	className?: string | undefined
	isDisabled?: boolean | undefined
	isInvalid?: boolean | undefined
	ariaLabel?: string | undefined
	labelledBy?: string | undefined
	describedBy?: string | undefined
	/** Shown while no listed option matches the value. */
	placeholder?: string | undefined
	/** Before the value in the trigger (a status dot). */
	leading?: View.Children<M, never> | undefined
	/**
	 * `false`: the list opens below the trigger instead of over it. Defaults to over it while an
	 * option is picked, below it while the placeholder shows (nothing to line up with the trigger).
	 */
	alignItemWithTrigger?: boolean | undefined
}>

/** The trigger's id, for a `<label for>`. */
export const selectControlId = (id: string): string => triggerId(id)

/** One option. */
export const selectOption = (value: string, label: string): SelectEntry => ({
	_tag: "Item",
	item: { value, label },
})

/** A labelled group of options. */
export const selectGroup = (label: string, options: ReadonlyArray<SelectOption>): SelectEntry => ({
	_tag: "Group",
	label,
	items: options,
})

/** Options from `{ value, label }` pairs. */
export const selectOptions = (
	options: ReadonlyArray<Readonly<{ value: string; label: string }>>,
): ReadonlyArray<SelectEntry> => Arr.map(options, (option) => selectOption(option.value, option.label))

export const SelectControl = <M>(h: Html.H<M>, options: SelectControlOptions<M>): View.Content<M> => {
	const alignItemWithTrigger =
		options.alignItemWithTrigger ??
		Arr.some(optionsOf(options.entries), (option) => option.value === options.value)
	return Select(h, {
		key: options.id,
		props: {
			id: options.id,
			value: options.value,
			entries: options.entries,
			alignItemWithTrigger,
		},
		onEmit: { ChangedValue: ({ value }) => options.onChange(value) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries: options.entries,
					size: options.size,
					className: options.className,
					isDisabled: options.isDisabled,
					isInvalid: options.isInvalid,
					ariaLabel: options.ariaLabel,
					labelledBy: options.labelledBy,
					describedBy: options.describedBy,
					placeholder: options.placeholder,
					leading: options.leading,
					alignItemWithTrigger,
				}),
			),
	})
}
