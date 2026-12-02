// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The query panel's update. Every edit leaves as the query's `ChangedQuery` for the host to apply;
 * the condition builder rewrites only the clauses it touched, so previews and saving see the string.
 */
import {
	QUERY_BUILDER_SPACE_AGGREGATIONS,
	type QueryBuilderSpaceAggregation,
	toQueryBuilderDataSource,
} from "@maple/query-model"
import { Array as Arr, Option, Record as Rec } from "effect"
import { QueryChange } from "../../../page/kit/query-builder/change"
import {
	canMatchAnyOf,
	fieldOf,
	fieldPickerItems,
	fieldsOf,
	operatorsOf,
} from "../../../page/kit/query-builder/condition-fields"
import {
	type ConditionRow,
	isAnyOf,
	isNoneOf,
	isUnspellable,
	isValueless,
	nextRowId,
	parseConditionRows,
	printConditionRowsOver,
	sameConditions,
} from "../../../page/kit/query-builder/condition-rows"
import type { QueryDraft } from "../../../page/kit/query-builder/draft"
import { type PanelSelect, type QueryPanelModel, type QueryPanelProps, type WhereMode } from "./messages"

/** The editor a query shows; only a Builder click leaves Text once the text editor was used. */
export const whereModeOf = (model: QueryPanelModel): WhereMode => model.whereMode ?? "builder"

/** The kept rows while they still mean the query's where clause, else none. */
const keptRowsOf = (model: QueryPanelModel, query: QueryDraft): Option.Option<ReadonlyArray<ConditionRow>> =>
	Option.flatMap(Option.fromNullishOr(model.conditions), (kept) =>
		Option.filter(parseConditionRows(query.whereClause, query.dataSource), (parsed) =>
			sameConditions(parsed, kept),
		).pipe(Option.map(() => kept)),
	)

/** The rows a query shows: the kept ones while they mean its where clause, else a fresh parse. */
export const conditionRowsOf = (
	model: QueryPanelModel,
	query: QueryDraft,
): Option.Option<ReadonlyArray<ConditionRow>> =>
	Option.orElse(keptRowsOf(model, query), () => parseConditionRows(query.whereClause, query.dataSource))

/** A fresh parse renumbers the rows: drop the rows and each row's picker state. */
const withoutBuilderState = (model: QueryPanelModel): QueryPanelModel => ({
	...model,
	conditions: null,
	fieldDrills: {},
	fieldSearches: {},
	valueSearches: {},
	openFieldRow: null,
})

/** The text editor was typed in: it stays the editor, and the rows read afresh later. */
export const typedInTextEditor = (model: QueryPanelModel): QueryPanelModel => ({
	...withoutBuilderState(model),
	whereMode: "text",
})

const toSpaceAggregation = (value: string): QueryBuilderSpaceAggregation | null =>
	Option.getOrNull(Arr.findFirst(QUERY_BUILDER_SPACE_AGGREGATIONS, (candidate) => candidate === value))

/** A select's value as a query change. */
export const selectChange = (select: PanelSelect, value: string): QueryChange | null => {
	switch (select) {
		case "source": {
			const source = toQueryBuilderDataSource(value)
			return source === null ? null : QueryChange.SetSource({ source })
		}
		case "spans":
			return QueryChange.SetRootOnly({ isRootOnly: value === "root" })
		case "aggregation-across": {
			const aggregation = toSpaceAggregation(value)
			return aggregation === null ? null : QueryChange.SetSpaceAggregation({ aggregation })
		}
		case "aggregation":
			return QueryChange.SetAggregation({ aggregation: value })
		case "orderDirection":
			return value === "asc" || value === "desc"
				? QueryChange.SetOrderDirection({ direction: value })
				: null
	}
}

/**
 * Whether a row holds several values: "is" only where the engine ORs (attribute filters),
 * "is not" as AND-ed excludes except on product events, whose excludes replace each other.
 */
export const holdsManyValues = (row: Pick<ConditionRow, "key" | "operator">, query: QueryDraft): boolean =>
	isAnyOf(row.operator)
		? canMatchAnyOf(fieldOf(row.key, query.dataSource), query.dataSource)
		: isNoneOf(row.operator) && query.dataSource !== "product_events"

/** The rows' next state: the Model keeping `rows`, and the clause change when the conditions changed. */
export type RowsStep = Readonly<{ model: QueryPanelModel; change: QueryChange | null }>

const kept = (
	model: QueryPanelModel,
	query: QueryDraft,
	before: ReadonlyArray<ConditionRow>,
	rows: ReadonlyArray<ConditionRow>,
): RowsStep => ({
	model: { ...model, conditions: rows },
	change: sameConditions(before, rows)
		? null
		: QueryChange.SetText({
				field: "whereClause",
				value: printConditionRowsOver(rows, query.whereClause, query.dataSource),
			}),
})

type RowsContext = Readonly<{ model: QueryPanelModel; query: QueryDraft; rows: ReadonlyArray<ConditionRow> }>

/** The rows as they stand, kept or freshly parsed; a clause the builder cannot show changes nothing. */
const withRows = (
	model: QueryPanelModel,
	query: QueryDraft,
	step: (context: RowsContext) => RowsStep,
): RowsStep =>
	Option.match(keptRowsOf(model, query), {
		onSome: (rows) => step({ model, query, rows }),
		// Stale kept rows mean the ids renumber: their picker state goes.
		onNone: () =>
			Option.match(parseConditionRows(query.whereClause, query.dataSource), {
				onNone: () => ({ model, change: null }),
				onSome: (rows) =>
					step({
						model: {
							...(model.conditions === null ? model : withoutBuilderState(model)),
							conditions: rows,
						},
						query,
						rows,
					}),
			}),
	})

const withRow = (
	model: QueryPanelModel,
	query: QueryDraft,
	rowId: string,
	step: (context: RowsContext & Readonly<{ row: ConditionRow }>) => RowsStep,
): RowsStep =>
	withRows(model, query, (context) =>
		Option.match(
			Arr.findFirst(context.rows, (row) => row.id === rowId),
			{
				onNone: () => ({ model: context.model, change: null }),
				onSome: (row) => step({ ...context, row }),
			},
		),
	)

const replaced = (rows: ReadonlyArray<ConditionRow>, next: ConditionRow): ReadonlyArray<ConditionRow> =>
	Arr.map(rows, (row) => (row.id === next.id ? next : row))

/** A new row opens its field picker, as the first thing to choose; the clause is unchanged. */
export const addedCondition = (model: QueryPanelModel, query: QueryDraft): RowsStep =>
	withRows(model, query, ({ model: current, rows }) => {
		const id = nextRowId(rows)
		return kept({ ...current, openFieldRow: id }, query, rows, [
			...rows,
			{ id, key: "", operator: "=", values: [] },
		])
	})

export const removedCondition = (model: QueryPanelModel, query: QueryDraft, rowId: string): RowsStep =>
	withRows(model, query, ({ model: current, rows }) =>
		kept(
			{
				...current,
				fieldDrills: Rec.remove(current.fieldDrills, rowId),
				fieldSearches: Rec.remove(current.fieldSearches, rowId),
				valueSearches: Rec.remove(current.valueSearches, rowId),
				openFieldRow: current.openFieldRow === rowId ? null : current.openFieldRow,
			},
			query,
			rows,
			Arr.filter(rows, (row) => row.id !== rowId),
		),
	)

/**
 * The field picker's pick: a group or "All fields" drills and the list stays open; a field (or a
 * typed key) sets the row's key. A pick is one of the offered items, so a dropped key cannot be.
 */
export const pickedField = (
	model: QueryPanelModel,
	props: QueryPanelProps,
	rowId: string,
	value: string,
): RowsStep =>
	withRow(model, props.query, rowId, ({ model: base, query, rows, row }) => {
		const fields = fieldsOf(query.dataSource, props.values)
		const drill = base.fieldDrills[rowId] ?? "all"
		const items = fieldPickerItems(fields, drill, base.fieldSearches[rowId] ?? "", query.dataSource)
		return Option.match(
			Arr.findFirst(items, (item) => item.value === value),
			{
				onNone: () => ({ model: base, change: null }),
				onSome: (item) => {
					if (item._tag === "Group" || item._tag === "Back")
						return {
							model: {
								...base,
								fieldDrills: {
									...base.fieldDrills,
									[rowId]: item._tag === "Group" ? item.group : "all",
								},
								fieldSearches: Rec.remove(base.fieldSearches, rowId),
								openFieldRow: rowId,
							},
							change: null,
						}
					const key = item._tag === "Field" ? item.field.key : item.key
					const closed = {
						...base,
						fieldDrills: Rec.remove(base.fieldDrills, rowId),
						fieldSearches: Rec.remove(base.fieldSearches, rowId),
						openFieldRow: null,
					}
					if (key === row.key) return { model: closed, change: null }
					const operators = operatorsOf(fieldOf(key, query.dataSource), query.dataSource)
					const operator = Arr.contains(operators, row.operator)
						? row.operator
						: (operators[0] ?? "=")
					return kept(closed, query, rows, replaced(rows, { ...row, key, operator, values: [] }))
				},
			},
		)
	})

/** The operator select; a valueless operator drops the values, a single-value one keeps the first. */
export const changedOperator = (
	model: QueryPanelModel,
	query: QueryDraft,
	rowId: string,
	operator: ConditionRow["operator"],
): RowsStep =>
	withRow(model, query, rowId, ({ model: base, rows, row }) => {
		const values = isValueless(operator)
			? []
			: holdsManyValues({ key: row.key, operator }, query)
				? row.values
				: Arr.take(row.values, 1)
		return kept(base, query, rows, replaced(rows, { ...row, operator, values }))
	})

/** The value picker's new values; one the grammar cannot spell is not taken (the view says why). */
export const changedValues = (
	model: QueryPanelModel,
	query: QueryDraft,
	rowId: string,
	values: ReadonlyArray<string>,
): RowsStep =>
	withRow(model, query, rowId, ({ model: base, rows, row }) =>
		Arr.some(values, isUnspellable)
			? { model: base, change: null }
			: kept(
					{ ...base, valueSearches: Rec.remove(base.valueSearches, rowId) },
					query,
					rows,
					replaced(rows, { ...row, values: Arr.dedupe(values) }),
				),
	)
