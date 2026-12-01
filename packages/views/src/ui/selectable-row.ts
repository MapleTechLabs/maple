import { cn } from "@maple/ui/lib/utils"
import { rowSelectedClass } from "./list-row.styles"
import { ROW_FOCUSED_CLASS, rowFocusAttributes } from "./row-focus"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

// `SelectableRow`: a bespoke row's frame (a `div`, or a link with `href`) with `listRow`'s selection
// lane and tint; a clickable one is a `pressable` with `selectedLane`. `className` owns the layout.

export type SelectableRowOptions<M> = Readonly<{
	isSelected: boolean
	/** The list page's keyboard-focused row. */
	isFocused?: boolean | undefined
	/** The row is a link to this URL. */
	href?: string | undefined
	/** A click anywhere on the row, for a row whose stretched `pressable` sits under columns with their own controls. */
	onClick?: M | undefined
	className?: string | undefined
	attributes?: ReadonlyArray<Attribute<M>> | undefined
}>

export const selectableRow = <M>(
	h: HtmlBuilder<M>,
	options: SelectableRowOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const attributes = [
		h.Class(cn(rowSelectedClass(options.isSelected), ROW_FOCUSED_CLASS, options.className)),
		h.DataAttribute("slot", "selectable-row"),
		...rowFocusAttributes(h, options.isFocused),
		...(options.onClick === undefined ? [] : [h.OnClick(options.onClick)]),
		...(options.attributes ?? []),
	]
	return options.href === undefined
		? h.div(attributes, children)
		: h.a([...attributes, h.Href(options.href)], children)
}
