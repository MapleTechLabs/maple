import { Array as Arr } from "effect"
import { applyQueryChange } from "../../../kit/query-builder/change"
import { type MetricOption, pickedMetric } from "../../../kit/query-builder/metric-options"
import type { MetricUnits } from "./drafts"
import type { EditorState } from "./editor-state"
import { withInferredUnit } from "./edits"

const lacksMetric = (query: EditorState["queries"][number]): boolean =>
	query.dataSource === "metrics" && query.metricName === ""

/** The first page's first metric fills any metrics query that has none yet (once), and brings its unit. */
export const withDefaultMetric = (
	state: EditorState,
	options: ReadonlyArray<MetricOption>,
	units: MetricUnits,
): EditorState => {
	const first = options[0]
	if (first === undefined || !Arr.some(state.queries, lacksMetric)) return state
	const change = pickedMetric(first.value, options)
	if (change === null || change._tag !== "SetMetric") return state
	return withInferredUnit(
		{
			...state,
			queries: Arr.map(state.queries, (query) =>
				lacksMetric(query) ? applyQueryChange(query, change) : query,
			),
		},
		units,
	)
}

type Seeded = Readonly<{
	state: EditorState | null
	initial: EditorState | null
	staged: EditorState | null
}>

/**
 * Units that answer after the editor was seeded move a unit nobody chose: the stored widget has
 * none and the editor's is still the seeded guess. A stored or picked unit is never replaced.
 */
export const withDeclaredUnits = <M extends Seeded>(
	model: M,
	storedUnit: string | undefined,
	units: MetricUnits,
): M => {
	const { state, initial, staged } = model
	if (storedUnit !== undefined || state === null || initial === null || state.unit !== initial.unit)
		return model
	return {
		...model,
		state: withInferredUnit(state, units),
		initial: withInferredUnit(initial, units),
		staged: staged === null ? null : withInferredUnit(staged, units),
	}
}
