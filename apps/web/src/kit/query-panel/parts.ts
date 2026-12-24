/** The pieces of a query panel body (Effect UI), as `page/kit/query-builder/parts`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { GROUP_BY_OPTIONS } from "@maple/query-client/query-builder"
import { toQueryBuilderMetricType } from "@maple/query-model"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { AddOnKey, QueryTextField } from "../query-builder/change"
import { type UnshowableReason, unshowableReasonOf } from "../query-builder/condition-rows"
import { groupBySelectionOf, type QueryDraft } from "../query-builder/draft"
import { whereTextareaId } from "../query-builder/where"
import { WhereFieldEvents, WhereFieldNoDeps, type WhereKeyLookup } from "../WhereField"
import { ConditionBuilder } from "./conditions"
import {
	type QueryPanelModel,
	QueryPanelMessage as Msg,
	type QueryPanelProps,
	type WhereMode,
} from "./messages"
import { PanelSelectView } from "./select"
import { conditionRowsOf, whereModeOf } from "./update"

type H = Html.H<Msg>
type Content = View.Content<Msg>

const ADD_ON_KEYS: ReadonlyArray<{ key: AddOnKey; label: string }> = [
	{ key: "groupBy", label: "Group by" },
	{ key: "having", label: "Having" },
	{ key: "orderBy", label: "Order by" },
	{ key: "limit", label: "Limit" },
	{ key: "legend", label: "Legend" },
]

/** Add-ons the results ignore: no query reads Having or Order by, and only a breakdown reads Limit. */
const isApplied = (key: AddOnKey, isBreakdown: boolean): boolean =>
	key !== "having" && key !== "orderBy" && (key !== "limit" || isBreakdown)

type AddOnState = Pick<QueryPanelProps, "query" | "isBreakdown">

/** The add-ons on offer. An ignored one that is on stays, so it can be turned off. */
export const addOnKeysOf = ({ query, isBreakdown }: AddOnState) =>
	Arr.filter(
		ADD_ON_KEYS,
		({ key }) =>
			// A metrics query groups from its "across" row; a Group by toggle would only hide that choice.
			(query.dataSource !== "metrics" || key !== "groupBy") &&
			(isApplied(key, isBreakdown) || query.addOns[key]),
	)

/** One line for each add-on that is on and changes nothing. */
export const ignoredAddOnsOf = ({ query, isBreakdown }: AddOnState): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(ADD_ON_KEYS, ({ key }) => query.addOns[key] && !isApplied(key, isBreakdown)),
		({ label }) => `${label} is not applied to the results.`,
	)

const WHERE_PLACEHOLDER = {
	traces: 'service.name = "checkout" AND status.code = "Error"',
	logs: 'service.name = "checkout" AND severity = "ERROR"',
	metrics: 'service.name = "checkout"',
	product_events: 'event.name = "signup_completed" AND country = "DE"',
}

const WHERE_TEXTAREA_CLASS = "min-h-[32px] resize-y text-base sm:text-xs"

/** The reads an active key's values need: the picked metric's, or the window's spans and resources. */
const lookupsOf = (
	query: QueryDraft,
	window: QueryPanelProps["window"],
): Readonly<{ attr: WhereKeyLookup | null; resource: WhereKeyLookup | null }> => {
	if (query.dataSource === "metrics") {
		const metricType = toQueryBuilderMetricType(query.metricType)
		return {
			attr:
				query.metricName !== "" && metricType !== null
					? { _tag: "Metric", metricName: query.metricName, metricType }
					: null,
			resource: null,
		}
	}
	if (query.dataSource === "product_events" || window === null) return { attr: null, resource: null }
	// A logs query filters on its own records and resources, which the traces need not hold.
	return query.dataSource === "logs"
		? {
				attr: { _tag: "Span", source: "logs", ...window },
				resource: { _tag: "Resource", source: "logs", ...window },
			}
		: { attr: { _tag: "Span", ...window }, resource: { _tag: "Resource", ...window } }
}

/** The text editor: the textarea under its highlight overlay, and its suggestion list. */
const WhereTextEditor = (h: H, props: QueryPanelProps, placeholder: string | undefined, className: string) =>
	WhereFieldNoDeps(h, {
		key: whereTextareaId(props.query.id),
		props: {
			id: whereTextareaId(props.query.id),
			value: props.query.whereClause,
			ariaLabel: `Where clause for query ${props.query.name}`,
			placeholder: placeholder ?? WHERE_PLACEHOLDER[props.query.dataSource],
			rows: 1,
			className,
			textareaClassName: WHERE_TEXTAREA_CLASS,
			dataSource: props.query.dataSource,
			values: props.values,
			lookups: lookupsOf(props.query, props.window),
		},
		onEmit: (event) =>
			WhereFieldEvents.match(event, {
				RequestedExpression: ({ expression }) => Msg.RequestedWhere({ expression }),
				PressedEnterWithoutList: () => undefined,
			}),
	})

/** Why the clause stays in the text editor, in one line. */
const UNSHOWABLE_NOTE = {
	mixedFields: "This filter mixes fields in an OR, so it stays in Text.",
	orOperators: "This filter uses an OR the builder can't show, so it stays in Text.",
	orNotApplied: "This OR group is on a field that can't be OR-ed, so it stays in Text.",
	syntax: "This filter uses syntax the builder can't show, so it stays in Text.",
} satisfies Record<UnshowableReason, string>

// What sits beside the floated controls takes this much room, or drops under them.
const BESIDE_CONTROLS = "flow-root min-w-52"

/**
 * Condition rows when the clause reads as rows (the default), else the text editor. The
 * Builder/Text switch and `trailing` (the span select) float top right, level with the first row.
 */
export const WhereClauseEditor = (
	h: H,
	props: QueryPanelProps,
	model: QueryPanelModel,
	options: Readonly<{
		placeholder?: string | undefined
		className?: string | undefined
		trailing?: ReadonlyArray<Content> | undefined
	}> = {},
) => {
	const { query } = props
	const rows = conditionRowsOf(model, query)
	const isBuilder = whereModeOf(model) === "builder" && Option.isSome(rows)
	const toggle = SegmentedSelect(h, {
		options: [
			{ value: "builder", label: "Builder", isDisabled: Option.isNone(rows) },
			{ value: "text", label: "Text" },
		],
		value: isBuilder ? "builder" : "text",
		onChange: (mode: WhereMode) => Msg.ChangedWhereMode({ mode }),
		size: "sm",
		ariaLabel: `Where clause editor for query ${query.name}`,
		className: "shrink-0",
	})
	// Capped at the editor's width and wrapping, so a narrow panel stacks the two instead of overflowing.
	const controls = HStack(h, {
		gap: "2",
		wrap: true,
		justify: "end",
		className: "float-right mb-1 ml-2 max-w-full",
	}).children(toggle, options.trailing ?? [])
	const note = Option.match(unshowableReasonOf(query.whereClause, query.dataSource), {
		onNone: () => [],
		onSome: (reason) => [
			// One line beside the controls where the editor is wide, else its own lines under them.
			HStack(h, { className: cn(BESIDE_CONTROLS, "min-h-7 @xl/where:min-w-100") }).children(
				Typography(h, { size: "xs", tone: "muted" }).children(UNSHOWABLE_NOTE[reason]),
			),
		],
	})
	const conditions = isBuilder
		? ConditionBuilder(
				h,
				props,
				model,
				Option.getOrElse(rows, () => []),
			)
		: []
	const addCondition = HStack(h, {
		className: cn(BESIDE_CONTROLS, "min-h-7", conditions.length > 0 && "mt-1"),
	}).children(
		Button(h, { variant: "ghost", size: "xs", className: "text-muted-foreground" }, [
			Icon(h, "PlusIcon"),
			"Add condition",
		]).on("click", Msg.ClickedAddCondition()),
	)
	return h.div.class(cn("@container/where flow-root", options.className ?? "min-w-0 flex-1")).children(
		controls,
		note,
		isBuilder
			? [...conditions, addCondition]
			: [
					WhereTextEditor(
						h,
						props,
						options.placeholder,
						// Under the note when there is one, else beside the controls.
						cn(BESIDE_CONTROLS, note.length > 0 && "clear-both"),
					),
				],
	)
}

/** A controlled text input that reports each keystroke. */
/** What a screen reader calls each text field: the visible label is loose text beside it. */
const TEXT_FIELD_LABELS = {
	having: "Having",
	legend: "Legend",
	limit: "Limit",
	orderBy: "Order by",
	stepInterval: "Step interval in seconds",
	whereClause: "Where",
} satisfies Readonly<Record<QueryTextField, string>>

export const TextInput = (
	h: H,
	options: Readonly<{
		id: string
		value: string
		placeholder: string
		className: string
		field: QueryTextField
		type?: string | undefined
	}>,
) =>
	Input(h, { id: options.id, className: options.className, type: options.type })
		.attrs({
			value: options.value,
			placeholder: options.placeholder,
			"aria-label": TEXT_FIELD_LABELS[options.field],
		})
		.on("input", ({ value }) => Msg.ChangedText({ field: options.field, value }))

export const AddOnToggles = (
	h: H,
	query: QueryDraft,
	keys: ReadonlyArray<{ key: AddOnKey; label: string }>,
) =>
	h.div
		.class("flex flex-wrap items-center gap-1.5 pt-1 border-t border-dashed")
		.children(
			Arr.map(keys, ({ key, label }) =>
				FilterChip(
					h,
					{ size: "xs", isPressed: query.addOns[key], onClick: Msg.ToggledAddOn({ key }) },
					[label],
				),
			),
		)

const SectionLabel = (h: H, text: string) =>
	h.span.class("text-2xs text-muted-foreground w-16 shrink-0").children(text)

const Row = (h: H, label: string, children: ReadonlyArray<Content>) =>
	h.div.class("flex items-center gap-2").children(SectionLabel(h, label), children)

/** The source's built-in dimensions as chips, and for product events the user and account property keys. */
const GroupBySelect = (h: H, props: QueryPanelProps) => {
	const { query } = props
	const selected = groupBySelectionOf(query)
	const items = [
		...Arr.map(
			Arr.filter(GROUP_BY_OPTIONS[query.dataSource], (option) => option.value !== "none"),
			(option) => option.value,
		),
		...(query.dataSource === "product_events" ? (props.values.propertyKeys ?? []) : []),
	]
	const id = `group-by-${query.id}`
	return Combobox(h, {
		key: id,
		props: { id, mode: "multiple", items, selected },
		onEmit: (event) =>
			event._tag === "ChangedSelection" ? Msg.ChangedGroupBy({ selected: event.selected }) : undefined,
		view: (combobox) =>
			h.div.class("flex-1 min-w-[140px]").children(
				ComboboxChipsView(h, combobox, {
					items,
					ariaLabel: "Group by",
					placeholder: selected.length === 0 ? "service.name" : "",
					emptyText: "No fields match",
					className: "text-xs font-mono",
				}),
			),
	})
}

/** The inputs each enabled add-on reveals. */
export const AddOnSections = (h: H, props: QueryPanelProps): ReadonlyArray<Content> => {
	const { query } = props
	if (!Arr.some(Rec.values(query.addOns), Boolean)) return []
	return [
		h.div.class("space-y-2 pt-1").children(
			query.addOns.groupBy &&
				query.dataSource !== "metrics" &&
				Row(h, "Group By", [GroupBySelect(h, props)]),
			query.addOns.having &&
				Row(h, "Having", [
					TextInput(h, {
						id: `having-${query.id}`,
						value: query.having,
						placeholder: "count > 10",
						className: "h-8 text-xs flex-1",
						field: "having",
					}),
				]),
			query.addOns.orderBy &&
				PanelSelectView(h, {
					id: `orderDirection:${query.id}`,
					value: query.orderByDirection,
					options: [
						{ value: "desc", label: "desc" },
						{ value: "asc", label: "asc" },
					],
					onPick: (value) => Msg.ChangedSelect({ select: "orderDirection", value }),
					size: "sm",
					className: "w-20",
					ariaLabel: "Order direction",
					toView: (parts) =>
						Row(h, "Order By", [
							TextInput(h, {
								id: `order-by-${query.id}`,
								value: query.orderBy,
								placeholder: "value",
								className: "h-8 text-xs flex-1",
								field: "orderBy",
							}),
							...parts,
						]),
				}),
			query.addOns.limit &&
				Row(h, "Limit", [
					TextInput(h, {
						id: `limit-${query.id}`,
						value: query.limit,
						placeholder: "10",
						className: "h-8 w-24 text-xs",
						field: "limit",
						type: "number",
					}),
				]),
			query.addOns.legend &&
				Row(h, "Legend", [
					TextInput(h, {
						id: `legend-${query.id}`,
						value: query.legend,
						placeholder: "Human-friendly series name",
						className: "h-8 text-xs flex-1",
						field: "legend",
					}),
				]),
		),
	]
}
