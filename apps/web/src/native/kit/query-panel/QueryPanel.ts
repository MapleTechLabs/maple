// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One query's builder panel (Effect UI), as `page/kit/query-builder/view` + `panel`: its source,
 * where clause (condition rows or text), aggregation and add-ons. The host keys it by query id,
 * keeps the draft, and applies each `ChangedQuery`.
 */
import { Component, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
	AGGREGATIONS_BY_SOURCE,
	buildTimeseriesQuerySpec,
	getMetricsAggregations,
	queryBadgeColor,
} from "@maple/query-engine/query-builder"
import { QUERY_BUILDER_DATA_SOURCES } from "@maple/query-model"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack } from "@maple/views/kit/Stack"
import { badgeVariants } from "@maple/views/ui/badge.styles"
import { Array as Arr, Option, String as Str } from "effect"
import { QueryChange } from "../../../page/kit/query-builder/change"
import { unshowableReasonOf } from "../../../page/kit/query-builder/condition-rows"
import type { QueryDraft } from "../../../page/kit/query-builder/draft"
import { ReadWhereKeyValues } from "../../queries/where-values"
import {
	ENTRY_MODEL,
	type QueryPanelModel,
	QueryPanelEvents as Events,
	QueryPanelMessage as Msg,
	QueryPanelModel as ModelSchema,
	QueryPanelProps,
	QueryPanelEvents,
} from "./messages"
import { MetricsBody } from "./metrics"
import { ADD_ON_KEYS, AddOnSections, AddOnToggles, TextInput, WhereClauseEditor } from "./parts"
import { PanelSelectView } from "./select"
import {
	addedCondition,
	changedOperator,
	changedValues,
	pickedField,
	removedCondition,
	type RowsStep,
	selectChange,
	typedInTextEditor,
} from "./update"

type H = Html.H<Msg>

export const QueryPanelDef = Html.component({
	name: "QueryPanel",
	props: QueryPanelProps,
	model: ModelSchema,
	message: Msg,
	events: QueryPanelEvents,
})

const SOURCE_LABEL = { traces: "Traces", logs: "Logs", metrics: "Metrics", product_events: "Product events" }

const SPAN_OPTIONS = [
	{ value: "all", label: "All spans" },
	{ value: "root", label: "Root spans" },
]

/** A query's letter chip (A, B, ...), solid in the query's series colour, as `page/kit/query-badge`. */
export const QueryBadge = <M>(h: Html.H<M>, index: number, name: string) =>
	h.span
		.attrs({
			class: badgeVariants({
				variant: "outline",
				mono: true,
				// The badge base already holds `shrink-0`; Foldkit dropped the repeat.
				className: cn("border-0 text-2xs text-on-fill", queryBadgeColor(index)),
			}),
			"data-slot": "badge",
		})
		.children(name)

const Header = (h: H, props: QueryPanelProps, model: QueryPanelModel) => {
	const { query } = props
	const leading = [
		IconButton(
			h,
			{
				size: "icon-xs",
				label: model.isCollapsed ? "Expand query" : "Collapse query",
				hasTooltip: false,
				className: "text-muted-foreground hover:text-foreground active:text-foreground",
			},
			[Icon(h, model.isCollapsed ? "ChevronRightIcon" : "ChevronDownIcon")],
		).on("click", Msg.ToggledCollapsed()),
		...(props.hasVisibilityToggle
			? Checkbox(h, {
					id: `query-visible-${query.id}-root`,
					inputId: `query-visible-${query.id}`,
					isChecked: !query.hidden,
					onToggle: Msg.ToggledVisible(),
					className: "shrink-0",
				})
			: []),
		QueryBadge(h, props.index, query.name),
	]
	const action = (label: string, message: Msg, isDisabled: boolean) =>
		Button(h, { variant: "ghost", size: "xs", isDisabled }, [label]).on("click", message)
	// One group, so on a narrow screen Clone and Remove wrap together and stay right-aligned.
	const trailing = props.hasHeaderActions
		? [
				HStack(h, { gap: "2", className: "ml-auto" }).children(
					action("Clone", Msg.ClickedClone(), false),
					action("Remove", Msg.ClickedRemove(), !props.canRemove),
				),
			]
		: []
	return PanelSelectView(h, {
		id: `source:${query.id}`,
		value: query.dataSource,
		options: Arr.map(QUERY_BUILDER_DATA_SOURCES, (value) => ({ value, label: SOURCE_LABEL[value] })),
		onPick: (value) => Msg.ChangedSelect({ select: "source", value }),
		size: "sm",
		className: "w-36 border-none bg-transparent shadow-none px-1",
		ariaLabel: "Query source",
		toView: (parts) =>
			h.div
				.class("flex flex-wrap items-center gap-2 px-3 py-2 bg-surface-sunken")
				.children(leading, parts, trailing),
	})
}

const aggregationOptions = (query: QueryDraft) =>
	query.dataSource === "metrics"
		? getMetricsAggregations(query.metricType, query.isMonotonic)
		: AGGREGATIONS_BY_SOURCE[query.dataSource]

const Body = (h: H, props: QueryPanelProps, model: QueryPanelModel) => {
	const { query } = props
	if (query.dataSource === "metrics") return MetricsBody(h, props, model, query)
	// The span select rides with the editor's Builder/Text switch, top right of the where area.
	const whereRow = (trailing: ReadonlyArray<View.Content<Msg>>) =>
		WhereClauseEditor(h, props, model, { className: "min-w-0", trailing })
	return [
		query.dataSource === "traces"
			? PanelSelectView(h, {
					id: `spans:${query.id}`,
					value: Str.includes("root_only = true")(query.whereClause) ? "root" : "all",
					options: SPAN_OPTIONS,
					onPick: (value) => Msg.ChangedSelect({ select: "spans", value }),
					size: "sm",
					className: "w-32 shrink-0",
					toView: whereRow,
				})
			: whereRow([]),
		PanelSelectView(h, {
			id: `aggregation:${query.id}`,
			value: query.aggregation,
			options: aggregationOptions(query),
			onPick: (value) => Msg.ChangedSelect({ select: "aggregation", value }),
			size: "sm",
			className: "w-40",
			toView: (parts) =>
				h.div.class("flex items-center gap-2 flex-wrap").children(
					parts,
					h.span.class("text-xs text-muted-foreground").children("every"),
					TextInput(h, {
						id: `step-${query.id}`,
						value: query.stepInterval,
						placeholder: props.intervalPlaceholder,
						className: "h-8 w-24 text-xs",
						field: "stepInterval",
					}),
					h.span.class("text-xs text-muted-foreground").children("seconds"),
				),
		}),
	]
}

// The engine's warning for a dropped OR group ends in the group's text: which filter is missing.
const OR_GROUP_DROPPED = /OR group ignored: only attribute filters can be OR-ed: (.+)$/s
const OR_RULE = "Only attribute filters can be OR-ed."

/** The engine's warnings in the panel's words: a dropped OR group names its group, once per group. */
export const panelWarningsOf = (
	warnings: ReadonlyArray<string>,
	options: Readonly<{ isRuleStated?: boolean }> = {},
): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.map(warnings, (warning) =>
			Option.match(
				Option.flatMap(Str.match(OR_GROUP_DROPPED)(warning), (match) =>
					Option.fromNullishOr(match[1]),
				),
				{
					onNone: () => warning,
					onSome: (group) =>
						options.isRuleStated === true
							? `This OR group is not applied: ${group}.`
							: `This OR group is not applied: ${group}. ${OR_RULE}`,
				},
			),
		),
	)

/** Clauses the builder could not apply as written. */
const WarningList = (h: H, warnings: ReadonlyArray<string>) =>
	warnings.length === 0
		? undefined
		: Alert(h, { variant: "warn", size: "sm" }).children(
				Icon(h, "CircleWarningIcon", { size: 14 }),
				AlertDescription(h, "text-severity-warn").children(
					h.ul.class("space-y-1").children(Arr.map(warnings, (warning) => h.li.children(warning))),
				),
			)

export const QueryPanelView = (h: H, props: QueryPanelProps, model: QueryPanelModel) => {
	const { query } = props
	return h.div.class("border rounded-md").children(
		Header(h, props, model),
		!model.isCollapsed &&
			h.div.class("p-3 space-y-3").children(
				Body(h, props, model),
				WarningList(
					h,
					panelWarningsOf(buildTimeseriesQuerySpec(query).warnings, {
						isRuleStated: Option.contains(
							unshowableReasonOf(query.whereClause, query.dataSource),
							"orNotApplied",
						),
					}),
				),
				// A metrics query groups from its "across" row; a Group by toggle would only hide that choice.
				AddOnToggles(
					h,
					query,
					query.dataSource === "metrics"
						? Arr.filter(ADD_ON_KEYS, ({ key }) => key !== "groupBy")
						: ADD_ON_KEYS,
				),
				AddOnSections(h, props),
			),
	)
}

type Impl = Parameters<typeof QueryPanelDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ToggledCollapsed: unknown }>["ToggledCollapsed"]>[0]

const changed = ($: Step, change: QueryChange) => $.emit(Events.ChangedQuery({ change }))

/** A rows step: the kept rows, and the clause edit when the conditions changed. */
const rowsStep = ($: Step, step: RowsStep) =>
	step.change === null
		? $.evolve(step.model)
		: $.evolve(step.model).emit(Events.ChangedQuery({ change: step.change }))

export const queryPanelImpl: Impl = {
	init: () => ENTRY_MODEL,
	update: {
		ToggledCollapsed: ($) => $.evolve({ isCollapsed: !$.model.isCollapsed }),
		ToggledVisible: ($) => changed($, QueryChange.ToggledHidden()),
		ChangedSelect: ($, { select, value }) => {
			const change = selectChange(select, value)
			return change === null ? $.model : changed($, change)
		},
		ChangedGroupBy: ($, { selected }) => changed($, QueryChange.SetGroupBy({ groupBy: selected })),
		PickedMetric: ($, { value }) => $.emit(Events.PickedMetric({ value })),
		TypedMetric: ($, { search }) => $.emit(Events.ChangedMetricSearch({ search })),
		// Typing in the text editor keeps it the editor, even once the text reads as rows.
		ChangedText: ($, { field, value }) => {
			const change = QueryChange.SetText({ field, value })
			return field === "whereClause"
				? $.evolve(typedInTextEditor($.model)).emit(Events.ChangedQuery({ change }))
				: changed($, change)
		},
		ToggledAddOn: ($, { key }) => changed($, QueryChange.ToggledAddOn({ key })),
		ClickedClone: ($) => $.emit(Events.ClickedClone()),
		ClickedRemove: ($) => $.emit(Events.ClickedRemove()),
		RequestedWhere: ($, { expression }) =>
			$.evolve(typedInTextEditor($.model)).emit(
				Events.ChangedQuery({
					change: QueryChange.SetText({ field: "whereClause", value: expression }),
				}),
			),
		// Switching editors keeps the rows in progress: a half-filled row is still there on the way back.
		ChangedWhereMode: ($, { mode }) => $.evolve({ whereMode: mode }),
		ClickedAddCondition: ($) => rowsStep($, addedCondition($.model, $.props.query)),
		ClickedRemoveCondition: ($, { rowId }) =>
			rowsStep($, removedCondition($.model, $.props.query, rowId)),
		PickedField: ($, { rowId, value }) => rowsStep($, pickedField($.model, $.props, rowId, value)),
		TypedField: ($, { rowId, value }) =>
			$.evolve({ fieldSearches: { ...$.model.fieldSearches, [rowId]: value }, openFieldRow: null }),
		ChangedOperator: ($, { rowId, operator }) =>
			rowsStep($, changedOperator($.model, $.props.query, rowId, operator)),
		ChangedValues: ($, { rowId, values }) =>
			rowsStep($, changedValues($.model, $.props.query, rowId, values)),
		TypedValue: ($, { rowId, value }) =>
			$.evolve({ valueSearches: { ...$.model.valueSearches, [rowId]: value } }),
	},
	view: (h, model) => QueryPanelView(h, h.props, model),
}

export const QueryPanelNoDeps = QueryPanelDef.make(queryPanelImpl)

export const QueryPanel = QueryPanelNoDeps.pipe(Component.provide([ReadWhereKeyValues.layer]))
