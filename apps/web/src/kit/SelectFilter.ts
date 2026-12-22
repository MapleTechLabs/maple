/** A compact toolbar select that shows its label before the value (Effect UI), shared by the list toolbars. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Typography } from "@maple/views/kit/Typography"

export type SelectFilterOptions<M> = Readonly<{
	/** The element ids' stem, also the instance's key. */
	id: string
	value: string
	entries: ReadonlyArray<SelectEntry>
	/** Read before the value, muted: "Status". */
	label: string
	/** The trigger's name, when `label` alone does not name it. */
	ariaLabel?: string | undefined
	/** The value as the trigger shows it after the label. */
	renderValue: (value: string) => string
	onPick: (value: string) => M
}>

/** One option of a `SelectFilter`. */
export const selectFilterItem = (value: string, label: string): SelectEntry => ({
	_tag: "Item",
	item: { value, label },
})

export const SelectFilter = <M>(h: Html.H<M>, options: SelectFilterOptions<M>): View.Content<M> =>
	Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries: options.entries,
					size: "sm",
					ariaLabel: options.ariaLabel ?? options.label,
					className: "h-7 w-auto min-w-28 text-xs",
					renderValue: (value) => [
						Typography(h, { tone: "muted" }).children(`${options.label} `),
						options.renderValue(value),
					],
				}),
			),
	})
