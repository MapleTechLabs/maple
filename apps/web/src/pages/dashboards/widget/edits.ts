import type { PanelType } from "@maple/domain/http"
import {
	createFormulaDraft,
	createQueryDraft,
	formulaLabel,
	queryLabel,
	type QueryBuilderDataSource,
} from "@maple/query-client/query-builder"
import { fromPanelType } from "../model/kit/chart-registry"
import { switchDataSource } from "../../../kit/query-builder/change"
import { formulaLetters, inferDefaultUnitForQueries, type MetricUnits } from "./drafts"
import type { EditorState, QueryDraft } from "./editor-state"
import { Array as Arr, Number as Num, Option, String as Str } from "effect"

export const updateQuery = (
	state: EditorState,
	queryId: string,
	update: (query: QueryDraft) => QueryDraft,
): EditorState => ({
	...state,
	queries: Arr.map(state.queries, (query) => (query.id === queryId ? update(query) : query)),
})

/** A change that can move the inferred unit: the unit follows the queries when they agree. */
export const withInferredUnit = (state: EditorState, units: MetricUnits): EditorState => ({
	...state,
	unit: inferDefaultUnitForQueries(state.queries, units) ?? state.unit,
})

/** Whether the queries agree on a unit, so an edit that reads it off them set it. */
export const infersUnit = (state: EditorState, units: MetricUnits): boolean =>
	inferDefaultUnitForQueries(state.queries, units) !== undefined

export const setAggregation = (
	state: EditorState,
	queryId: string,
	aggregation: string,
	units: MetricUnits,
): EditorState =>
	withInferredUnit(
		updateQuery(state, queryId, (query) => ({ ...query, aggregation })),
		units,
	)

export const setDataSource = (
	state: EditorState,
	queryId: string,
	dataSource: QueryBuilderDataSource,
	units: MetricUnits,
): EditorState =>
	reconcileFunnelSource(
		withInferredUnit(
			updateQuery(state, queryId, (query) => switchDataSource(query, dataSource)),
			units,
		),
	)

/**
 * The letter after the highest one in use, past any removed letter a formula still names. Past Z it
 * is the first free letter, since a formula can only name A to Z.
 */
const nextQueryIndex = ({ queries, formulas, removedLetters }: EditorState): number => {
	// A formula reads names in upper case, so a stored `a` takes the letter A.
	const names: ReadonlyArray<string> = Arr.map(queries, (query) => Str.toUpperCase(query.name))
	const first = Option.match(
		Arr.findLastIndex(Arr.range(0, 25), (index) => names.includes(queryLabel(index))),
		{
			onNone: () => queries.length,
			onSome: (highest) => Num.max(queries.length, Num.increment(highest)),
		},
	)
	const reserved = Arr.intersection(removedLetters, formulaLetters(formulas))
	const isFree = (index: number) =>
		!names.includes(queryLabel(index)) && !reserved.includes(queryLabel(index))
	const next = Option.getOrElse(
		Arr.findFirst(Arr.range(first, Num.sum(first, reserved.length)), isFree),
		() => first,
	)
	return next <= 25 ? next : Option.getOrElse(Arr.findFirst(Arr.range(0, 25), isFree), () => next)
}

/** A default draft under the next letter. */
export const addQuery = (state: EditorState, id: string): EditorState => ({
	...state,
	queries: [...state.queries, { ...createQueryDraft(nextQueryIndex(state)), id }],
})

/** A copy appended under the next letter. */
export const cloneQuery = (state: EditorState, sourceId: string, id: string): EditorState => {
	const found = Arr.findFirst(state.queries, (query) => query.id === sourceId)
	if (Option.isNone(found)) return state
	const source = found.value
	return {
		...state,
		queries: [...state.queries, { ...source, id, name: queryLabel(nextQueryIndex(state)) }],
	}
}

/** The last query stays. The others keep their letters: formulas name them. */
export const removeQuery = (state: EditorState, queryId: string): EditorState =>
	state.queries.length === 1
		? state
		: {
				...state,
				queries: Arr.filter(state.queries, (query) => query.id !== queryId),
				removedLetters: Arr.union(
					state.removedLetters,
					Arr.intersection(
						Arr.map(
							Arr.filter(state.queries, (query) => query.id === queryId),
							(query) => Str.toUpperCase(query.name),
						),
						formulaLetters(state.formulas),
					),
				),
			}

/** The first label past the count that no formula has or names. */
const nextFormulaIndex = (formulas: EditorState["formulas"]): number => {
	const taken = [
		...Arr.map(formulas, (formula) => Str.toUpperCase(formula.name)),
		...formulaLetters(formulas),
	]
	return Option.getOrElse(
		Arr.findFirst(
			Arr.range(formulas.length, Num.sum(formulas.length, taken.length)),
			(index) => !taken.includes(formulaLabel(index)),
		),
		() => formulas.length,
	)
}

export const addFormula = (state: EditorState, id: string): EditorState => ({
	...state,
	formulas: [
		...state.formulas,
		{
			...createFormulaDraft(
				nextFormulaIndex(state.formulas),
				Arr.map(state.queries, (query) => query.name),
			),
			id,
		},
	],
})

/** The others keep their labels: later formulas and a stat's series name them. */
export const removeFormula = (state: EditorState, formulaId: string): EditorState => ({
	...state,
	formulas: Arr.filter(state.formulas, (formula) => formula.id !== formulaId),
})

/**
 * On a funnel, a product-event query A means the step editor; leaving the funnel type turns those
 * steps back into a product-event count query.
 */
export const reconcileFunnelSource = (state: EditorState): EditorState => {
	const first = state.queries[0]
	if (state.visualization === "funnel") {
		if (first?.dataSource !== "product_events")
			return state.funnel.source === "product_events"
				? { ...state, funnel: { ...state.funnel, source: "query_set" } }
				: state
		if (state.funnel.source === "product_events") return state
		return {
			...state,
			funnel: {
				...state.funnel,
				source: "product_events",
				steps:
					state.funnel.steps.length > 0 ? state.funnel.steps : [{ kind: "event", eventName: "" }],
			},
		}
	}
	if (state.funnel.source !== "product_events") return state
	return {
		...state,
		funnel: { ...state.funnel, source: "query_set" },
		queries: Arr.map(state.queries, (query, index) =>
			index === 0 && query.dataSource !== "product_events"
				? switchDataSource(query, "product_events")
				: query,
		),
	}
}

/** The panel's persisted pair, keeping a chart id already of that panel. */
export const setPanelType = (state: EditorState, panel: PanelType): EditorState => {
	const { visualization, chartId } = fromPanelType(panel, state.chartId)
	return reconcileFunnelSource({ ...state, visualization, chartId: chartId ?? state.chartId })
}
