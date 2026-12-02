import { Array as Arr } from "effect"
import { applyQueryChange } from "../../../../page/kit/query-builder/change"
import { type MetricOption, pickedMetric } from "../../../../page/kit/query-builder/metric-options"
import type { EditorState } from "./editor-state"

/** The first page's first metric fills any metrics query that has none yet (once). */
export const withDefaultMetric = (state: EditorState, options: ReadonlyArray<MetricOption>): EditorState => {
	const first = options[0]
	if (first === undefined) return state
	const change = pickedMetric(first.value, options)
	if (change === null || change._tag !== "SetMetric") return state
	return {
		...state,
		queries: Arr.map(state.queries, (query) =>
			query.dataSource === "metrics" && query.metricName === ""
				? applyQueryChange(query, change)
				: query,
		),
	}
}
