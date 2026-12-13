import { Array as Arr } from "effect"
import { applyQueryChange } from "../../../kit/query-builder/change"
import { type MetricOption, pickedMetric } from "../../../kit/query-builder/metric-options"
import type { UnitOrigin } from "./def"
import type { MetricUnits } from "./drafts"
import type { EditorState } from "./editor-state"
import { withInferredUnit } from "./edits"

const lacksMetric = (query: EditorState["queries"][number]): boolean =>
	query.dataSource === "metrics" && query.metricName === ""

/** Whether a late answer may set the unit: an edit inferred it, or nobody set it and the widget stores none. */
const followsAnswer = (origin: UnitOrigin, storedUnit: string | undefined): boolean =>
	origin === "inferred" || (origin === "opened" && storedUnit === undefined)

/**
 * The first page's first metric fills any metrics query that has none yet (once). Its unit comes
 * with it unless the unit shown was hand-picked or is the stored widget's.
 */
export const withDefaultMetric = (
	state: EditorState,
	options: ReadonlyArray<MetricOption>,
	units: MetricUnits,
	storedUnit: string | undefined,
	origin: UnitOrigin,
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
	return followsAnswer(origin, storedUnit) ? withInferredUnit(filled, units) : filled
}

type Seeded = Readonly<{
	state: EditorState | null
	initial: EditorState | null
	staged: EditorState | null
	unitOrigin: UnitOrigin
}>

/**
 * Units that answer late move a unit nobody chose: one an edit read off the queries, or the one the
 * editor opened on when the stored widget has none. A stored or hand-picked unit is never replaced,
 * whatever its value.
 */
export const withDeclaredUnits = <M extends Seeded>(
	model: M,
	storedUnit: string | undefined,
	units: MetricUnits,
): M => {
	const { state, initial, staged } = model
	if (state === null || initial === null) return model
	const follow = (editor: EditorState): EditorState =>
		followsAnswer(model.unitOrigin, storedUnit) ? withInferredUnit(editor, units) : editor
	return {
		...model,
		state: follow(state),
		// What the widget opened on moves with the answer either way, so an undone edit is not a change.
		initial: storedUnit === undefined ? withInferredUnit(initial, units) : initial,
		staged: staged === null ? null : follow(staged),
	}
}
