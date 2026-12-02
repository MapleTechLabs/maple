// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The compact labelled select in the repository scan pages' list toolbars (Effect UI), as `page/security/kit/select-filter`. */
import type { Html } from "@effect/ui/html"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Typography } from "@maple/views/kit/Typography"

/** One option of a `SelectFilter`. */
export const selectItem = (value: string, label: string): SelectEntry => ({
	_tag: "Item",
	item: { value, label },
})

export type SelectFilterOptions<M> = Readonly<{
	id: string
	value: string
	entries: ReadonlyArray<SelectEntry>
	/** Shown muted before the value: `Status Open`. */
	label: string
	/** The trigger's name, when its label alone should name it. */
	ariaLabel?: string | undefined
	renderValue: (value: string) => string
	onPick: (value: string) => M
}>

/** A toolbar select that shows its label before its value; the caller owns the value. */
export const SelectFilter = <M>(h: Html.H<M>, options: SelectFilterOptions<M>) =>
	Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries: options.entries,
					size: "sm",
					ariaLabel: options.ariaLabel,
					className: "h-7 w-auto min-w-28 text-xs",
					renderValue: (value) => [
						Typography(h, { tone: "muted" }).children(`${options.label} `),
						options.renderValue(value),
					],
				}),
			),
	})
