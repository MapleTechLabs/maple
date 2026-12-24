/** One of the query panel's selects (Effect UI), as `page/kit/query-builder/panel-select`. */
import { Array as Arr, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Select, SelectView } from "@maple/views/kit/Select"
import { AggregationItem, aggregationEntries } from "../query-builder/aggregation-options"
import type { QueryPanelMessage as Msg } from "./messages"

type H = Html.H<Msg>

export type PanelSelectOptions<R = never> = Readonly<{
	/** The element ids' stem (`<id>-trigger`...), as the Foldkit panel named them. */
	id: string
	/** Always the draft's value. */
	value: string
	/** `note` and `title` mark an option that says nothing here: the note beside it, the reason on hover. */
	options: ReadonlyArray<Readonly<{ value: string; label: string; note?: string; title?: string }>>
	onPick: (value: string) => Msg | undefined
	size?: "sm" | "default" | undefined
	className?: string | undefined
	ariaLabel?: string | undefined
	/** Names the select and its pick: an `ariaLabel` alone replaces the pick for screen readers. */
	name?: string | undefined
	/** `false`: the list opens below the trigger instead of over it. */
	alignItemWithTrigger?: boolean | undefined
	/** Places the trigger and its siblings (hidden input, portal) in the caller's layout. */
	toView: (parts: ReadonlyArray<View.Content<Msg>>) => View.Content<Msg, R>
}>

export const PanelSelectView = <R = never>(h: H, options: PanelSelectOptions<R>) => {
	const entries = aggregationEntries(options.options)
	const picked = Arr.findFirst(options.options, (option) => option.value === options.value).pipe(
		Option.map((option) => option.label),
		Option.getOrElse(() => options.value),
	)
	return Select(h, {
		key: options.id,
		props: {
			id: options.id,
			value: options.value,
			entries,
			alignItemWithTrigger: options.alignItemWithTrigger,
		},
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			options.toView(
				SelectView(h, select, {
					entries,
					size: options.size,
					className: options.className,
					ariaLabel: options.name === undefined ? options.ariaLabel : `${options.name}: ${picked}`,
					alignItemWithTrigger: options.alignItemWithTrigger,
					renderItem: (option) => AggregationItem(h, options.options, option.value, option.label),
				}),
			),
	})
}
