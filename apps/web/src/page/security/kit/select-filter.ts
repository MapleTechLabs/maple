import type { Html, HtmlBuilder } from "foldkit/html"
import * as Select from "@maple/views/ui/select"
import * as SelectView from "@maple/views/ui/select-view"
import { typography } from "@maple/views/ui/typography"

// The compact labelled select in the repository scan pages' list toolbars.

/** One option of a `selectFilter`. */
export const selectItem = (value: string, label: string): SelectView.SelectEntry => ({
	_tag: "Item",
	item: { value, label },
})

/** A toolbar select that shows `label` before its value, for the repository scan pages. */
export const selectFilter = <M>(
	h: HtmlBuilder<M>,
	select: Select.Model,
	entries: ReadonlyArray<SelectView.SelectEntry>,
	label: string,
	renderValue: (value: string) => string,
	wrap: (message: Select.Message) => M,
): Html =>
	h.submodel({
		slotId: select.id,
		model: select,
		view: SelectView.view,
		viewInputs: {
			entries,
			size: "sm",
			className: "h-7 w-auto min-w-28 text-xs",
			renderValue: (value) => [typography(h, { tone: "muted" }, [`${label} `]), renderValue(value)],
			toView: (parts) => h.div([h.Class("contents")], parts),
		},
		toParentMessage: wrap,
	})
