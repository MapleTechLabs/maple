// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The trace page's URL: its id, the list filters riding on it, and its correlation window. */
import { TraceId } from "@maple/domain"
import { spanAttributeFilterKey } from "@maple/domain/where-clause"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"

/** A pasted id may carry whitespace; anything still undecodable is not found. */
export const decodeTraceId = (raw: string): Option.Option<TraceId> =>
	Schema.decodeOption(TraceId)(Str.trim(raw))

/** Logs and product events correlate within the trace's span window plus 5 minutes either side. */
const WINDOW_MARGIN_MS = Num.multiply(Num.multiply(5, 60), 1000)

export const correlationWindow = (
	traceStartTime: string,
	totalDurationMs: number,
): Option.Option<{ readonly startTime: string; readonly endTime: string }> => {
	const startMs = parseWarehouseDateTime(traceStartTime)
	return Number.isNaN(startMs)
		? Option.none()
		: Option.some({
				startTime: formatWarehouseDateTime(Num.subtract(startMs, WINDOW_MARGIN_MS)),
				endTime: formatWarehouseDateTime(
					Num.sum(Num.sum(startMs, totalDurationMs), WINDOW_MARGIN_MS),
				),
			})
}

/** The correlation reads' window, 15 s-snapped so the key decodes back into the request. */
export const snappedCorrelationWindow = (traceStartTime: string, totalDurationMs: number) =>
	Option.map(correlationWindow(traceStartTime, totalDurationMs), ({ startTime, endTime }) => ({
		startTime: snapTimestamp(startTime),
		endTime: snapTimestamp(endTime),
	}))

// The list filters riding on the trace page's URL, for the way back to /traces: everything but
// the page's own `spanId`, `t` and `view`, kept verbatim.
const OWN_PARAMS = ["spanId", "t", "view"]

/** The URL's query without the page's own. */
export const listQueryOf = (search: string): string => {
	const params = new URLSearchParams(search)
	Arr.forEach(OWN_PARAMS, (name) => params.delete(name))
	return params.toString()
}

/** The "Traces" crumb and the not-found back links. */
export const backToTracesHref = (listQuery: string): string =>
	listQuery === "" ? "/traces" : `/traces?${listQuery}`

/** A trace page href that keeps the list's params. */
export const withListQuery = (href: string, listQuery: string): string => {
	if (listQuery === "") return href
	const [path, own = ""] = Str.split("?")(href)
	return own === "" ? `${path}?${listQuery}` : `${path}?${listQuery}&${own}`
}

export const TraceView = Schema.Literals(["waterfall", "timeline", "flow"])
export type TraceView = typeof TraceView.Type

/** A fresh list query carrying only this attribute (the span panel's Filter / Exclude). */
export const attributeFilterUrl = (
	scope: "span" | "resource",
	key: string,
	value: string,
	isExclude: boolean,
): string => {
	// A span attribute named like a span field (`span.kind`) keeps its escape, or the list reads the field.
	const filterKey = scope === "span" ? spanAttributeFilterKey(key) : key
	const entry = isExclude ? { key: filterKey, value, negated: true } : { key: filterKey, value }
	return hrefOf(
		AppRoute.Traces({
			search:
				scope === "resource" ? { resourceAttributeFilters: [entry] } : { attributeFilters: [entry] },
		}),
	)
}
