// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A metrics aggregation select's options (Effect UI): the list entries, a marked option's muted
 * note beside its label, and the line shown while a marked option is the picked one.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { MetricsAggregationOption } from "@maple/query-client/query-builder"
import type { SelectEntry } from "@maple/views/kit/Select"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"

/** The select's entries; a marked option carries its reason as the row's tooltip. */
export const aggregationEntries = (
	options: ReadonlyArray<MetricsAggregationOption>,
): ReadonlyArray<SelectEntry> =>
	Arr.map(options, (option) => ({
		_tag: "Item" as const,
		item: {
			value: option.value,
			label: option.label,
			...Option.match(Option.fromUndefinedOr(option.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
		},
	}))

/** A list row: the label, and the note of an option that says nothing for the metric. */
export const AggregationItem = <M>(
	h: Html.H<M>,
	options: ReadonlyArray<MetricsAggregationOption>,
	value: string,
	label: string,
): View.Children<M, never> => {
	const note = Option.flatMapNullishOr(
		Arr.findFirst(options, (option) => option.value === value),
		(option) => option.note,
	)
	return Option.match(note, {
		onNone: () => [label],
		onSome: (text) => [
			h.span
				.class("flex items-baseline justify-between gap-3")
				.children(label, Typography(h, { size: "3xs", tone: "muted" }).children(text)),
		],
	})
}

/** Why the picked aggregation says nothing for the metric, or nothing when it is a sound pick. */
export const AggregationWarning = <M>(
	h: Html.H<M>,
	options: ReadonlyArray<MetricsAggregationOption>,
	value: string,
) =>
	Option.getOrNull(
		Option.map(
			Option.flatMapNullishOr(
				Arr.findFirst(options, (option) => option.value === value),
				(option) => option.title,
			),
			(title) =>
				// `basis-full`: its own line under a wrapping row of controls.
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "basis-full" }).children(
					title,
				),
		),
	)
