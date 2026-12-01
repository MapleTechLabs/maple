// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { Array as Arr } from "effect"
import { ActiveFilterChips } from "../../kit/filters/ActiveFilterChips"
import { chipId, type LogsQuery, logFilterChips, withoutChips } from "./query"

/**
 * The applied filters as removable chips (Effect UI), as `./view`'s `chipsView`; URL namespace
 * chips hide while an app-wide pin is on. Each removal hands the host the query without it.
 */
export const LogsFilterChips = <M>(
	h: Html.H<M>,
	options: Readonly<{
		query: LogsQuery
		pinnedNamespace: string | null
		onChange: (query: LogsQuery) => M
	}>,
) => {
	const { query, pinnedNamespace } = options
	const all = logFilterChips(query)
	const shown = Arr.filter(
		all,
		(chip) =>
			pinnedNamespace === null || (chip.param !== "namespaces" && chip.param !== "excludedNamespaces"),
	)
	return (
		ActiveFilterChips(h, {
			chips: Arr.map(shown, (chip) => ({
				id: chipId(chip),
				label: chip.label,
				values: chip.values,
				isNegated: chip.negated,
				operator: chip.operator,
				onRemove: options.onChange(
					withoutChips(
						query,
						Arr.filter(all, (other) => chipId(other) === chipId(chip)),
					),
				),
				// The chip's tooltip keeps the full id; the trace page abbreviates to the same 8 characters.
				valueLabel: chip.param === "traceId" ? (value: string) => shortId(value, "trace") : undefined,
			})),
			onClearAll: options.onChange(withoutChips(query, all)),
		}) ?? h.div.class("hidden")
	)
}
