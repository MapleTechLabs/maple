// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The where clause as `[field] [operator] [values]` rows (Effect UI), AND-ed, each picked from the
 * query's own vocabulary, as `page/kit/query-builder/condition-builder-view`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxPickerView } from "@maple/views/kit/ComboboxPicker"
import { ComboboxChipsView, ComboboxView } from "@maple/views/kit/ComboboxView"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	type ConditionField,
	type FieldPickerItem,
	fieldOf,
	fieldPickerItems,
	fieldsOf,
	groupLabelOf,
	isOwnedElsewhere,
	OPERATOR_LABEL,
	operatorsOf,
	sharesLabel,
	valueSuggestionsOf,
} from "../query-builder/condition-fields"
import { type ConditionRow, isUnspellable, isValueless } from "../query-builder/condition-rows"
import type { QueryDraft } from "../query-builder/draft"
import { type QueryPanelModel, QueryPanelMessage as Msg, type QueryPanelProps } from "./messages"
import { PanelSelectView } from "./select"
import { holdsManyValues } from "./update"

type H = Html.H<Msg>
type Content = View.Content<Msg>

const GROUP_SHORT = { common: "", resource: "resource", attribute: "attr", property: "property" }

export const conditionPickerId = (queryId: string, rowId: string, part: "field" | "values"): string =>
	`cond-${queryId}-${rowId}-${part}`

export const operatorSelectId = (queryId: string, rowId: string): string => `whereOp:${queryId}:${rowId}`

/** The pick as the list shows it: no `attr.` / `resource.` prefix, the group named only to tell two fields apart. */
const FieldTrigger = (h: H, field: ConditionField, isLabelShared: boolean): View.Children<Msg, never> =>
	isLabelShared && field.group !== "common"
		? [
				field.label,
				Typography(h, { size: "2xs", tone: "subtle", as: "span", className: "ml-1.5" }).children(
					GROUP_SHORT[field.group],
				),
			]
		: [field.label]

const FieldItem = (
	h: H,
	item: FieldPickerItem,
	dataSource: QueryDraft["dataSource"],
	isSearching: boolean,
): View.Children<Msg, never> => {
	const line = (label: string, trailing: ReadonlyArray<Content>) =>
		HStack(h, { gap: "2", justify: "between", shrink: true, className: "w-full" }).children(
			Typography(h, { truncate: true, as: "span" }).children(label),
			trailing,
		)
	const hint = (text: string) =>
		Typography(h, {
			size: "2xs",
			tone: "subtle",
			mono: true,
			as: "span",
			truncate: true,
			className: "max-w-1/2",
		}).children(text)
	switch (item._tag) {
		case "Field":
			return [
				line(
					item.field.label,
					item.field.group === "common"
						? [hint(item.field.key)]
						: isSearching
							? [hint(GROUP_SHORT[item.field.group])]
							: [],
				),
			]
		case "Group":
			return [
				line(groupLabelOf(item.group, dataSource), [
					HStack(h, { gap: "1", as: "span" }).children(
						hint(String(item.count)),
						Icon(h, "ChevronRightIcon", { size: 12, className: "text-foreground-subtle" }),
					),
				]),
			]
		case "Back":
			return [
				HStack(h, { gap: "1.5", as: "span" }).children(
					Icon(h, "ChevronLeftIcon", { size: 12, className: "text-foreground-subtle" }),
					"All fields",
				),
			]
		case "Custom":
			return [line(`Use "${item.key}"`, [])]
	}
}

const FIELD_CELL = "col-span-2 col-start-2 row-start-1 min-w-32 @xl/where:col-span-1"
const OPERATOR_CELL = "col-start-2 row-start-2 @xl/where:col-start-3 @xl/where:row-start-1"
const VALUES_CELL =
	"col-span-2 col-start-3 row-start-2 min-w-0 @xl/where:col-span-1 @xl/where:col-start-4 @xl/where:row-start-1"
const REMOVE_CELL = "col-start-4 row-start-1 @xl/where:col-start-5"
// Wide (the where area, `@container/where`): one line of [lead] [field] [operator] [values] [remove].
// Narrow: the lead, field and remove on one line, then the operator and values under the field.
const ROW_GRID =
	"grid min-w-52 grid-cols-[2.5rem_max-content_minmax(0,1fr)_auto] items-center gap-1.5 @xl/where:min-w-108 @xl/where:grid-cols-[2.5rem_minmax(8rem,max-content)_max-content_minmax(10rem,1fr)_auto]"

type RowInputs = Readonly<{
	props: QueryPanelProps
	model: QueryPanelModel
	row: ConditionRow
	index: number
	rowFields: ReadonlyArray<ConditionField>
}>

const FieldPicker = (h: H, { props, model, row, index, rowFields }: RowInputs) => {
	const { query } = props
	const id = conditionPickerId(query.id, row.id, "field")
	const drill = model.fieldDrills[row.id] ?? "all"
	const search = model.fieldSearches[row.id] ?? ""
	const fields = fieldsOf(query.dataSource, props.values)
	const field = fieldOf(row.key, query.dataSource)
	const items = fieldPickerItems(fields, drill, search, query.dataSource)
	const byValue = new Map(Arr.map(items, (item) => [item.value, item]))
	const firstGroup = Option.getOrNull(Arr.findFirst(items, (item) => item._tag === "Group"))
	const isOpening = model.openFieldRow === row.id
	return Combobox(h, {
		// A drill restarts the list open, its search cleared.
		key: `${id}-${drill}`,
		props: {
			id,
			mode: "single",
			items: Arr.map(items, (item) => item.value),
			selected: row.key === "" ? [] : [row.key],
			isUnfiltered: true,
			highlightsSelected: true,
			autoHighlight: isOpening,
			initialOpen: isOpening,
		},
		onEmit: (event) =>
			event._tag === "ChangedValue"
				? Msg.PickedField({ rowId: row.id, value: event.value })
				: event._tag === "ChangedInput"
					? Msg.TypedField({ rowId: row.id, value: event.value })
					: undefined,
		view: (combobox) =>
			h.div.class(FIELD_CELL).children(
				ComboboxPickerView(h, combobox, {
					items: Arr.map(items, (item) => item.value),
					// The label replaces the trigger's text for screen readers, so it carries the pick.
					ariaLabel:
						row.key === ""
							? `Field for condition ${Num.increment(index)}`
							: `Field for condition ${Num.increment(index)}: ${row.key}`,
					searchPlaceholder: "Search fields…",
					emptyText: "No fields match",
					trigger:
						row.key === ""
							? ["Choose field"]
							: FieldTrigger(h, field, sharesLabel(field, [...fields, ...rowFields])),
					isPlaceholder: row.key === "",
					tooltip: row.key === "" ? undefined : row.key,
					triggerClassName: "w-full max-w-80",
					triggerSize: "sm",
					renderItem: (value) => {
						const item = byValue.get(value)
						return item === undefined
							? [value]
							: FieldItem(h, item, query.dataSource, Str.trim(search) !== "")
					},
					itemClassName: (value) =>
						firstGroup !== null && value === firstGroup.value
							? "mt-1 border-t border-border-subtle pt-1"
							: undefined,
				}),
			),
	})
}

/** A row's field in words, for the labels of its controls. */
const rowFieldLabel = (row: ConditionRow, dataSource: QueryDraft["dataSource"]): string =>
	row.key === "" ? "new condition" : fieldOf(row.key, dataSource).label

/** "Service is checkout, api", or just "Service" before a value is picked. */
const rowSummary = (row: ConditionRow, dataSource: QueryDraft["dataSource"]): string =>
	row.key === ""
		? "new condition"
		: Arr.join(
				[
					rowFieldLabel(row, dataSource),
					...(isValueless(row.operator) || row.values.length > 0
						? [OPERATOR_LABEL[row.operator]]
						: []),
					...(row.values.length === 0 ? [] : [Arr.join(row.values, ", ")]),
				],
				" ",
			)

const UNSPELLABLE_NOTE = `A value can't contain both ' and "`
const VALUE_HINT = "Type a value and press Enter"

const ValuePicker = (h: H, { props, model, row, index }: RowInputs): View.Children<Msg> => {
	const { query } = props
	const id = conditionPickerId(query.id, row.id, "values")
	const isMany = holdsManyValues(row, query)
	const suggestions = valueSuggestionsOf(fieldOf(row.key, query.dataSource), query.dataSource, props.values)
	const typed = Str.trim(model.valueSearches[row.id] ?? "")
	const isUnspellableTyped = isUnspellable(typed)
	// What is typed is offered first when it is not already a suggestion, so Enter or a click adds it.
	const isTypedNew =
		typed !== "" &&
		!isUnspellableTyped &&
		!Arr.contains(suggestions, typed) &&
		!Arr.contains(row.values, typed)
	const items = isUnspellableTyped ? [] : isTypedNew ? [typed, ...suggestions] : suggestions
	const emptyText = isUnspellableTyped ? UNSPELLABLE_NOTE : VALUE_HINT
	const ariaLabel = `Value for condition ${Num.increment(index)}: ${rowFieldLabel(row, query.dataSource)}`
	const renderItem = (value: string): View.Children<Msg, never> =>
		isTypedNew && value === typed ? [`Use "${value}"`] : [value]
	const picker = Combobox(h, {
		key: `${id}-${isMany ? "many" : "one"}`,
		props: {
			id,
			mode: isMany ? "multiple" : "single",
			items,
			selected: row.values,
			// The typed value is highlighted, so Enter takes it.
			autoHighlight: isTypedNew,
			highlightsSelected: !isMany,
		},
		onEmit: (event) =>
			event._tag === "ChangedSelection"
				? Msg.ChangedValues({ rowId: row.id, values: event.selected })
				: event._tag === "ChangedValue"
					? Msg.ChangedValues({ rowId: row.id, values: [event.value] })
					: Msg.TypedValue({ rowId: row.id, value: event.value }),
		view: (combobox) => {
			if (isMany)
				return h.div.class("min-w-0").children(
					ComboboxChipsView(h, combobox, {
						items,
						ariaLabel,
						placeholder: row.values.length === 0 ? "Value" : "",
						emptyText,
						size: "sm",
						renderItem,
					}),
				)
			const parts = ComboboxView(h, combobox, {
				items,
				ariaLabel,
				placeholder: "Value",
				emptyText,
				size: "sm",
				renderItem,
			})
			return h.div.class("min-w-0").children(parts.field, parts.rest)
		},
	})
	return [
		picker,
		isUnspellableTyped &&
			Typography(h, { size: "2xs", tone: "warning", as: "p" }).children(UNSPELLABLE_NOTE),
	]
}

const ConditionRowView = (h: H, inputs: RowInputs) => {
	const { props, row, index } = inputs
	const { query } = props
	const connector = Typography(h, {
		size: "xs",
		tone: "muted",
		className: "col-start-1 row-start-1",
	}).children(index === 0 ? "Where" : "and")
	const remove = IconButton(
		h,
		{
			size: "icon-xs",
			label: `Remove condition ${Num.increment(index)}: ${rowSummary(row, query.dataSource)}`,
			hasTooltip: false,
			className: cn(REMOVE_CELL, "text-muted-foreground hover:text-foreground active:text-foreground"),
		},
		[Icon(h, "XmarkIcon")],
	).on("click", Msg.ClickedRemoveCondition({ rowId: row.id }))
	const field = FieldPicker(h, inputs)
	const layout = (parts: View.Children<Msg>) =>
		h.div
			.key(row.id)
			.attrs({ class: ROW_GRID, "data-slot": "condition-row" })
			.children(connector, field, parts, remove)
	if (row.key === "") return layout([])
	const fieldLabel = rowFieldLabel(row, query.dataSource)
	const operators = operatorsOf(fieldOf(row.key, query.dataSource), query.dataSource, row.operator)
	return PanelSelectView(h, {
		id: operatorSelectId(query.id, row.id),
		value: row.operator,
		options: Arr.map(operators, (operator) => ({ value: operator, label: OPERATOR_LABEL[operator] })),
		onPick: (value) =>
			Option.match(
				Arr.findFirst(operators, (operator) => operator === value),
				{
					onNone: () => undefined,
					onSome: (operator) => Msg.ChangedOperator({ rowId: row.id, operator }),
				},
			),
		size: "sm",
		// As wide as the operator's words, not the select's default 9rem.
		className: cn(OPERATOR_CELL, "min-w-16"),
		ariaLabel: `Operator for condition ${Num.increment(index)}: ${fieldLabel} ${OPERATOR_LABEL[row.operator]}`,
		alignItemWithTrigger: false,
		toView: (parts) =>
			layout([
				...parts,
				!isValueless(row.operator) &&
					VStack(h, { gap: "1", className: VALUES_CELL }).children(ValuePicker(h, inputs)),
			]),
	})
}

/** The rows a query shows; a row another control owns (traces `root_only`) is in the clause but not drawn. */
export const ConditionBuilder = (
	h: H,
	props: QueryPanelProps,
	model: QueryPanelModel,
	rows: ReadonlyArray<ConditionRow>,
): View.Children<Msg> => {
	const { query } = props
	const shown = Arr.filter(rows, (row) => !isOwnedElsewhere(row.key, query.dataSource))
	const rowFields = Arr.map(
		Arr.filter(shown, (row) => row.key !== ""),
		(row) => fieldOf(row.key, query.dataSource),
	)
	// A plain block, not a stack: each row lays out against the editor's floated controls itself.
	return shown.length === 0
		? []
		: [
				h.div
					.attrs({
						"aria-label": `Conditions for query ${query.name}`,
						class: "space-y-1.5",
						role: "group",
					})
					.children(
						Arr.map(shown, (row, index) =>
							ConditionRowView(h, { props, model, row, index, rowFields }),
						),
					),
			]
}
