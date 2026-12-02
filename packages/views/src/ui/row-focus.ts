import type { Attribute, HtmlBuilder } from "foldkit/html"
export { ROW_FOCUSED_CLASS, LIST_ROW_SELECTOR } from "./row-focus.helpers"

/** A keyed list's row: `data-list-row`, and `data-focused` on the focused one. Nothing for a row no list keys. */
export const rowFocusAttributes = <M>(
	h: HtmlBuilder<M>,
	isFocused: boolean | undefined,
): ReadonlyArray<Attribute<M>> =>
	isFocused === undefined
		? []
		: [h.DataAttribute("list-row", ""), ...(isFocused ? [h.DataAttribute("focused", "true")] : [])]
