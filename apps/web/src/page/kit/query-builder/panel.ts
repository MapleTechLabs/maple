import {
	QUERY_BUILDER_SPACE_AGGREGATIONS,
	type QueryBuilderSpaceAggregation,
	toQueryBuilderDataSource,
} from "@maple/query-model"
import { Command, type Update } from "foldkit"
import type { Resources } from "../../../platform/resources"
import * as Combobox from "@maple/views/ui/combobox"
import * as Select from "@maple/views/ui/select"
import { QueryChange } from "./change"
import {
	addedCondition,
	changedWhereMode,
	fieldStep,
	isOperatorSelect,
	operatorSelectId,
	operatorStep,
	removedCondition,
	typedInTextEditor,
	valuesStep,
} from "./conditions"
import { groupBySelectionOf } from "./draft"
import { Message, type Model, OutMessage } from "./panel-message"
import { type PanelInputs, whereStep } from "./where"
import { Array as Arr, Option, String as Str } from "effect"

// One `QueryPanel`'s update: its draft edits, where editors and condition builder.

export * from "./panel-message"
export type { PanelInputs } from "./where"
export { operatorSelectId }

type Return = Update.ReturnWithOutMessage<Model, Message, OutMessage, Resources>

const toggled = (list: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	list.includes(value) ? Arr.filter(list, (item) => item !== value) : [...list, value]

const changed = (
	model: Model,
	queryId: string,
	change: QueryChange,
	commands?: Return["commands"],
): Return => ({
	model,
	...(commands === undefined ? undefined : { commands }),
	outMessage: OutMessage.ChangedQuery({ queryId, change }),
})

/** A select's value as a query change, by which select it is (`<field>:<query id>`). */
const toSpaceAggregation = (value: string): QueryBuilderSpaceAggregation | null =>
	Option.getOrNull(Arr.findFirst(QUERY_BUILDER_SPACE_AGGREGATIONS, (candidate) => candidate === value))

const selectChange = (field: string, value: string): QueryChange | null => {
	switch (field) {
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
		default:
			return null
	}
}

const selectStep = (model: Model, id: string, message: Select.Message): Return => {
	const current = model.selects[id] ?? Select.init(id, { value: "", selectedIndex: null })
	const next = Select.update(current, message)
	const lifted: Model = { ...model, selects: { ...model.selects, [id]: next.model } }
	const commands = Command.mapMessages(next.commands ?? [], (inner) =>
		Message.GotSelectMessage({ id, message: inner }),
	)
	if (next.outMessage === undefined) return { model: lifted, commands }
	const [field, queryId = ""] = Str.split(":")(id)
	const change = selectChange(field, next.outMessage.value)
	return change === null ? { model: lifted, commands } : changed(lifted, queryId, change, commands)
}

/** The picker edits the draft's selection, never a stale or empty copy of it (a loaded widget). */
const groupByStep = (
	model: Model,
	queryId: string,
	message: Combobox.Message,
	inputs: PanelInputs | undefined,
): Return => {
	const stored = model.groupBys[queryId] ?? Combobox.init(`group-by-${queryId}`, "multiple")
	const query = inputs?.queryOf(queryId)
	const current = query === undefined ? stored : { ...stored, selected: [...groupBySelectionOf(query)] }
	const next = Combobox.update(current, message)
	const lifted: Model = { ...model, groupBys: { ...model.groupBys, [queryId]: next.model } }
	const commands = Command.mapMessages(next.commands ?? [], (inner) =>
		Message.GotGroupByMessage({ queryId, message: inner }),
	)
	if (next.outMessage === undefined || next.outMessage._tag !== "ChangedSelection")
		return { model: lifted, commands }
	return changed(
		lifted,
		queryId,
		QueryChange.SetGroupBy({ groupBy: [...next.outMessage.selected] }),
		commands,
	)
}

export const metricPickerIdOf = (queryId: string): string => `metric-${queryId}`

/** The metric picker: a pick goes to the host, typing re-reads the list. */
const metricStep = (model: Model, queryId: string, value: string, message: Combobox.Message): Return => {
	const stored = model.metricPickers[queryId] ?? Combobox.init(metricPickerIdOf(queryId), "single")
	const current = stored.isOpen ? stored : { ...stored, inputValue: value }
	const next = Combobox.update(current, message)
	const lifted: Model = { ...model, metricPickers: { ...model.metricPickers, [queryId]: next.model } }
	const commands = Command.mapMessages(next.commands ?? [], (inner) =>
		Message.GotMetricMessage({ queryId, value, message: inner }),
	)
	if (message._tag === "ChangedInput")
		return {
			model: lifted,
			commands,
			outMessage: OutMessage.ChangedMetricSearch({ search: message.value }),
		}
	return next.outMessage?._tag === "ChangedValue"
		? {
				model: lifted,
				commands,
				outMessage: OutMessage.PickedMetric({ queryId, value: next.outMessage.value }),
			}
		: { model: lifted, commands }
}

/** Where-editor and condition-builder Messages need `inputs` (the drafts and autocomplete values); without them they are ignored. */
export const update = (model: Model, message: Message, inputs?: PanelInputs): Return =>
	Message.match<Return>(message, {
		GotSelectMessage: ({ id, message: inner }) =>
			isOperatorSelect(id) ? operatorStep(model, id, inner, inputs) : selectStep(model, id, inner),
		GotGroupByMessage: ({ queryId, message: inner }) => groupByStep(model, queryId, inner, inputs),
		GotMetricMessage: ({ queryId, value, message: inner }) => metricStep(model, queryId, value, inner),
		ToggledCollapsed: ({ queryId }) => ({
			model: { ...model, collapsed: toggled(model.collapsed, queryId) },
		}),
		ToggledVisible: ({ queryId }) => changed(model, queryId, QueryChange.ToggledHidden()),
		// Typing in the text editor keeps it the editor, even once the text reads as rows.
		ChangedText: ({ queryId, field, value }) =>
			changed(
				field === "whereClause" ? typedInTextEditor(model, queryId) : model,
				queryId,
				QueryChange.SetText({ field, value }),
			),
		ToggledAddOn: ({ queryId, key }) => changed(model, queryId, QueryChange.ToggledAddOn({ key })),
		ClickedClone: ({ queryId }) => ({ model, outMessage: OutMessage.ClickedClone({ queryId }) }),
		ClickedRemove: ({ queryId }) => ({ model, outMessage: OutMessage.ClickedRemove({ queryId }) }),
		GotWhereField: ({ message: inner }) => {
			if (inputs === undefined) return { model }
			const next = whereStep(model, inner, inputs)
			return next.outMessage === undefined
				? next
				: { ...next, model: typedInTextEditor(next.model, next.outMessage.queryId) }
		},
		ChangedWhereMode: ({ queryId, mode }) => changedWhereMode(model, queryId, mode),
		ClickedAddCondition: ({ queryId }) => addedCondition(model, queryId, inputs),
		ClickedRemoveCondition: ({ queryId, rowId }) => removedCondition(model, queryId, rowId, inputs),
		GotConditionField: ({ queryId, rowId, message: inner }) =>
			fieldStep(model, queryId, rowId, inner, inputs),
		GotConditionValues: ({ queryId, rowId, message: inner }) =>
			valuesStep(model, queryId, rowId, inner, inputs),
	})
