import { cn } from "@maple/ui/lib/utils"
import {
	nativeSelectIconStyles,
	nativeSelectLeadingStyles,
	nativeSelectStyles,
	nativeSelectWrapperStyles,
} from "./native-select.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { icon } from "./icon"
import { Array as Arr } from "effect"

// `NativeSelect`: the browser's own select in the kit's frame, for long or plain option lists.

export type NativeSelectOption = Readonly<{ value: string; label: string }>
export type NativeSelectEntry =
	| Readonly<{ _tag: "Option"; option: NativeSelectOption }>
	| Readonly<{ _tag: "Group"; label: string; options: ReadonlyArray<NativeSelectOption> }>

export const nativeOption = (value: string, label: string): NativeSelectEntry => ({
	_tag: "Option",
	option: { value, label },
})
export const nativeOptGroup = (
	label: string,
	options: ReadonlyArray<NativeSelectOption>,
): NativeSelectEntry => ({
	_tag: "Group",
	label,
	options,
})

const optionView = <M>(h: HtmlBuilder<M>, option: NativeSelectOption, selected: string | undefined): Html =>
	h.option(
		[
			h.DataAttribute("slot", "native-select-option"),
			...(option.value === selected ? [h.Selected(true)] : []),
			h.Value(option.value),
		],
		[option.label],
	)

/** `<NativeSelect>`: a styled native `<select>` with the chevron overlay; uncontrolled (`defaultValue`). */
export const nativeSelect = <Message>(
	h: HtmlBuilder<Message>,
	options: Readonly<{
		size?: "sm" | "default"
		className?: string
		defaultValue?: string
		/** Controlled: the select shows this value on every render, whatever was picked last. */
		value?: string
		isDisabled?: boolean | undefined
		/** A mark before the value (the picked option's status dot); decorative, the value names it. */
		leading?: Html | undefined
		attributes?: ReadonlyArray<Attribute<Message>>
	}>,
	entries: ReadonlyArray<NativeSelectEntry>,
): Html => {
	const size = options.size ?? "default"
	return h.div(
		[
			h.Class(cn(nativeSelectWrapperStyles, options.className)),
			h.DataAttribute("size", size),
			h.DataAttribute("slot", "native-select-wrapper"),
		],
		[
			...(options.leading === undefined
				? []
				: [h.span([h.AriaHidden(true), h.Class(nativeSelectLeadingStyles)], [options.leading])]),
			h.select(
				[
					...(options.attributes ?? []),
					h.Class(nativeSelectStyles),
					...(options.leading === undefined ? [] : [h.DataAttribute("leading", "")]),
					h.DataAttribute("size", size),
					h.DataAttribute("slot", "native-select"),
					...(options.isDisabled === true ? [h.Disabled(true)] : []),
					...(options.value === undefined ? [] : [h.Value(options.value)]),
				],
				Arr.map(entries, (entry) =>
					entry._tag === "Option"
						? optionView(h, entry.option, options.value ?? options.defaultValue)
						: h.optgroup(
								[
									h.Attribute("class", ""),
									h.DataAttribute("slot", "native-select-optgroup"),
									h.LabelAttr(entry.label),
								],
								Arr.map(entry.options, (option) =>
									optionView(h, option, options.value ?? options.defaultValue),
								),
							),
				),
			),
			icon(h, "ChevronExpandYIcon", {
				className: nativeSelectIconStyles,
				attributes: [h.Attribute("stroke-width", "2"), h.DataAttribute("slot", "native-select-icon")],
			}),
		],
	)
}
