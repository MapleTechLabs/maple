// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One of the query panel's selects (Effect UI), as `page/kit/query-builder/panel-select`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Array as Arr } from "effect"
import type { QueryPanelMessage as Msg } from "./messages"

type H = Html.H<Msg>

export type PanelSelectOptions<R = never> = Readonly<{
	/** The element ids' stem (`<id>-trigger`...), as the Foldkit panel named them. */
	id: string
	/** Always the draft's value. */
	value: string
	options: ReadonlyArray<Readonly<{ value: string; label: string }>>
	onPick: (value: string) => Msg | undefined
	size?: "sm" | "default" | undefined
	className?: string | undefined
	ariaLabel?: string | undefined
	/** `false`: the list opens below the trigger instead of over it. */
	alignItemWithTrigger?: boolean | undefined
	/** Places the trigger and its siblings (hidden input, portal) in the caller's layout. */
	toView: (parts: ReadonlyArray<View.Content<Msg>>) => View.Content<Msg, R>
}>

export const PanelSelectView = <R = never>(h: H, options: PanelSelectOptions<R>) => {
	const entries: ReadonlyArray<SelectEntry> = Arr.map(options.options, (item) => ({
		_tag: "Item" as const,
		item,
	}))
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
					ariaLabel: options.ariaLabel,
					alignItemWithTrigger: options.alignItemWithTrigger,
				}),
			),
	})
}
