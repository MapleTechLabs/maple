// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { NativeSelectEntry, NativeSelectOption } from "../ui/native-select.helpers"
import {
	nativeSelectIconStyles,
	nativeSelectLeadingStyles,
	nativeSelectStyles,
	nativeSelectWrapperStyles,
} from "../ui/native-select.styles"
import { Icon } from "./Icon"

// `NativeSelect` (Effect UI): the browser's own select in the kit's frame, as
// `../ui/native-select`. The builder that comes back is the `<select>` (the wrapper, leading mark
// and chevron are drawn around it): `.on("change", ({ value }) => Picked({ value }))`.

export {
	nativeOptGroup,
	nativeOption,
	type NativeSelectEntry,
	type NativeSelectOption,
} from "../ui/native-select.helpers"

export type NativeSelectOptions<M> = Readonly<{
	size?: "sm" | "default" | undefined
	className?: string | undefined
	/** The option drawn selected on first render. */
	defaultValue?: string | undefined
	/** Controlled: the select shows this value on every render, whatever was picked last. */
	value?: string | undefined
	isDisabled?: boolean | undefined
	/** A mark before the value (the picked option's status dot); decorative, the value names it. */
	leading?: View.Content<M> | undefined
}>

const OptionView = <M>(h: Html.H<M>, option: NativeSelectOption, selected: string | undefined) =>
	h.option
		.attrs({ "data-slot": "native-select-option", value: option.value })
		.selected(option.value === selected)
		.children(option.label)

export const NativeSelect = <M>(
	h: Html.H<M>,
	options: NativeSelectOptions<M>,
	entries: ReadonlyArray<NativeSelectEntry>,
) => {
	const size = options.size ?? "default"
	const selected = options.value ?? options.defaultValue
	const select = h.select
		.attrs({
			class: nativeSelectStyles,
			"data-leading": options.leading === undefined ? undefined : "",
			"data-size": size,
			"data-slot": "native-select",
		})
		.disabled(options.isDisabled === true)
		.children(
			Arr.map(entries, (entry) =>
				entry._tag === "Option"
					? OptionView(h, entry.option, selected)
					: h.optgroup
							.attrs({ class: "", "data-slot": "native-select-optgroup", label: entry.label })
							.children(Arr.map(entry.options, (option) => OptionView(h, option, selected))),
			),
		)
	return (options.value === undefined ? select : select.value(options.value)).forward((control) =>
		h.div
			.attrs({
				class: cn(nativeSelectWrapperStyles, options.className),
				"data-size": size,
				"data-slot": "native-select-wrapper",
			})
			.children(
				options.leading !== undefined &&
					h.span
						.attrs({ "aria-hidden": "true", class: nativeSelectLeadingStyles })
						.children(options.leading),
				control,
				Icon(h, "ChevronExpandYIcon", { className: nativeSelectIconStyles }).attrs({
					"stroke-width": "2",
					"data-slot": "native-select-icon",
				}),
			),
	)
}
