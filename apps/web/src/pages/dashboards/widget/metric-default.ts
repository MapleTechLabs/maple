import { Array as Arr } from "effect"
import { applyQueryChange } from "../../../kit/query-builder/change"
import { type MetricOption, pickedMetric } from "../../../kit/query-builder/metric-options"
import { inferDefaultUnitForQueries, type MetricUnits } from "./drafts"
import type { EditorState } from "./editor-state"
import { withInferredUnit } from "./edits"

const lacksMetric = (query: EditorState["queries"][number]): boolean =>
	query.dataSource === "metrics" && query.metricName === ""

/**
 * The first page's first metric fills any metrics query that has none yet (once). Its unit comes
 * with it unless the stored widget already names one.
 */
export const withDefaultMetric = (
	state: EditorState,
	options: ReadonlyArray<MetricOption>,
	units: MetricUnits,
	storedUnit: string | undefined,
): EditorState => {
	const first = options[0]
	if (first === undefined || !Arr.some(state.queries, lacksMetric)) return state
	const change = pickedMetric(first.value, options)
	if (change === null || change._tag !== "SetMetric") return state
	const filled = {
		...state,
		queries: Arr.map(state.queries, (query) =>
			lacksMetric(query) ? applyQueryChange(query, change) : query,
		),
	}
	return storedUnit === undefined ? withInferredUnit(filled, units) : filled
}

type Seeded = Readonly<{
	state: EditorState | null
	initial: EditorState | null
	staged: EditorState | null
}>

type Known = Readonly<{ before: MetricUnits; after: MetricUnits }>

/** A unit that is still what the queries inferred before the answer follows the answer. */
const followed = (state: EditorState, { before, after }: Known): EditorState =>
	state.unit === inferDefaultUnitForQueries(state.queries, before) ? withInferredUnit(state, after) : state

/**
 * Units that answer late move a unit nobody chose. Untouched since the editor was seeded, it moves
 * only when the stored widget has none; moved by an edit made before the answer, it moves while it
 * is still that edit's inference. A stored or hand-picked unit is never replaced.
 */
export const withDeclaredUnits = <M extends Seeded>(
	model: M,
	storedUnit: string | undefined,
	known: Known,
): M => {
	const { state, initial, staged } = model
	if (state === null || initial === null) return model
	// What the widget opened on moves with the answer either way, so an undone edit is not a change.
	const opened = storedUnit === undefined ? withInferredUnit(initial, known.after) : initial
	if (state.unit !== initial.unit)
		return {
			...model,
			state: followed(state, known),
			initial: opened,
			staged: staged === null ? null : followed(staged, known),
		}
	if (storedUnit !== undefined) return model
	return {
		...model,
		state: withInferredUnit(state, known.after),
		initial: opened,
		staged: staged === null ? null : withInferredUnit(staged, known.after),
	}
}
