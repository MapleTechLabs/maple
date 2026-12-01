// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { rowSelectedClass } from "../ui/list-row.styles"
import { ROW_FOCUSED_CLASS, rowFocusAttributes } from "./RowFocus"

// `SelectableRow` (Effect UI): a bespoke row's frame (a `div`, or a link with `href`) with
// `ListRow`'s selection lane and tint, as `../ui/selectable-row`. `className` owns the layout;
// chain `.on("click", message)` for a click anywhere on the row.

export type SelectableRowOptions = Readonly<{
	isSelected: boolean
	/** The list page's keyboard-focused row. */
	isFocused?: boolean | undefined
	/** The row is a link to this URL. */
	href?: string | undefined
	className?: string | undefined
}>

export const SelectableRow = <M>(h: Html.H<M>, options: SelectableRowOptions) =>
	(options.href === undefined ? h.div : h.a.attr("href", options.href)).attrs({
		class: cn(rowSelectedClass(options.isSelected), ROW_FOCUSED_CLASS, options.className),
		"data-slot": "selectable-row",
		...rowFocusAttributes(options.isFocused),
	})
