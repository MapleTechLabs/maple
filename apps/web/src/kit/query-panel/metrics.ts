/**
 * A metrics query's body (Effect UI), as `page/kit/query-builder/metrics-body`: the metric picker,
 * the where clause, and the two aggregation stages.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { defaultSpaceAggregation, MetricsMetric } from "@maple/domain/query-engine"
import { getMetricsAggregations, type MetricsAggregationOption } from "@maple/query-client/query-builder"
import { QUERY_BUILDER_SPACE_AGGREGATIONS } from "@maple/query-model"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxChipsView, ComboboxView } from "@maple/views/kit/ComboboxView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { MetricTemporalityBadge } from "@maple/views/kit/MetricType"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { groupBySelectionOf, type QueryDraft } from "../query-builder/draft"
import { AggregationWarning } from "../query-builder/aggregation-options"
import { metricValueOf } from "../query-builder/metric-options"
import { groupByChoicesOf } from "../query-builder/metrics-body"
import { metricPickerIdOf } from "../query-builder/panel"
import { type QueryPanelModel, QueryPanelMessage as Msg, type QueryPanelProps } from "./messages"
import { TextInput, WhereClauseEditor } from "./parts"
import { PanelSelectView } from "./select"
import type { ReadWhereKeyValues } from "../../queries/where-values"

type H = Html.H<Msg>
type Content = View.Content<Msg>
type MetricsQuery = Extract<QueryDraft, { dataSource: "metrics" }>
type Option_ = QueryPanelProps["metricOptions"][number]

/** The fetched page, with the draft's metric kept selectable when the page lacks it. */
const optionsWith = (query: MetricsQuery, value: string, options: ReadonlyArray<Option_>) =>
	value === "" || Arr.some(options, (option) => option.value === value)
		? options
		: [
				{ value, label: `${query.metricName} (${query.metricType})`, isMonotonic: query.isMonotonic },
				...options,
			]

/** What the draft's metric reported with, when the fetched page lists it; unknown otherwise. */
const temporalitiesOf = (props: QueryPanelProps, query: MetricsQuery) =>
	Option.getOrUndefined(
		Option.flatMapNullishOr(
			Arr.findFirst(props.metricOptions, (option) => option.value === metricValueOf(query)),
			(option) => option.temporalities,
		),
	)

const Picker = (h: H, props: QueryPanelProps, query: MetricsQuery) => {
	const value = query.metricName === "" ? "" : metricValueOf(query)
	const listed = optionsWith(query, value, props.metricOptions)
	const term = Str.trim(props.metricSearch)
	const id = metricPickerIdOf(query.id)
	const items = Arr.map(listed, (option) => option.value)
	return Combobox(h, {
		key: `${id}-${value}`,
		// Closed, the input reads the metric's name, never `name::type`: the selection is the name.
		props: {
			id,
			mode: "single",
			items,
			selected: value === "" ? [] : [value],
			selectedLabel: query.metricName,
			isUnfiltered: true,
			highlightsSelected: true,
		},
		onEmit: (event) =>
			event._tag === "ChangedValue"
				? Msg.PickedMetric({ value: event.value })
				: event._tag === "ChangedInput"
					? Msg.TypedMetric({ search: event.value })
					: undefined,
		view: (combobox) => {
			const parts = ComboboxView(h, combobox, {
				items,
				placeholder: "Search metrics…",
				// The empty message replaces the list only when nothing is listed.
				emptyText:
					listed.length > 0 ? "" : term === "" ? "No metrics found" : `No metrics match "${term}"`,
				// Measured: the positioner resolves the input (30 px), not the input group.
				anchorsInput: true,
				renderItem: (item) => [
					Option.getOrElse(
						Option.map(
							Arr.findFirst(listed, (option) => option.value === item),
							(option) => option.label,
						),
						() => item,
					),
				],
				isUnfiltered: true,
				className: "h-8 flex-1 text-xs",
			})
			return h.div.class("flex items-center gap-2").children(
				h.span.class("text-xs text-muted-foreground shrink-0").children("Metric"),
				parts.field,
				// The type is shown beside the name: the input reads the name alone.
				query.metricName !== "" &&
					Typography(h, { size: "xs", tone: "muted", mono: true, className: "shrink-0" }).children(
						query.metricType,
					),
				query.metricName !== "" &&
					MetricTemporalityBadge(h, temporalitiesOf(props, query) ?? [], "xs"),
				parts.rest,
			)
		},
	})
}

const GroupByFields = (h: H, props: QueryPanelProps, query: MetricsQuery) => {
	const selected = groupBySelectionOf(query)
	const keys = props.breakdownKeys
	const offered = Arr.dedupe([
		"service.name",
		...Arr.map(keys.attributes, (key) => `attr.${key}`),
		...Arr.map(keys.resources, (key) => `resource.${key}`),
	])
	const choices = groupByChoicesOf(offered, selected)
	const id = `group-by-${query.id}`
	return Combobox(h, {
		key: id,
		props: { id, mode: "multiple", items: choices.items, selected },
		onEmit: (event) =>
			event._tag === "ChangedSelection" ? Msg.ChangedGroupBy({ selected: event.selected }) : undefined,
		view: (combobox) =>
			h.div.class("flex-1 min-w-[220px]").children(
				ComboboxChipsView(h, combobox, {
					items: choices.items,
					placeholder: selected.length === 0 ? "Everything (no breakdown)" : "",
					ariaLabel: "Group series by",
					emptyText: choices.emptyText,
					className: "text-xs font-mono",
				}),
			),
	})
}

const SPACE_OPTIONS = Arr.map(QUERY_BUILDER_SPACE_AGGREGATIONS, (value) => ({ value, label: value }))

const SELECT_LABELS = {
	aggregation: "Aggregation",
	"aggregation-across": "Aggregation across series",
} as const

const AggregationRow = (
	h: H,
	query: MetricsQuery,
	select: Readonly<{
		field: "aggregation" | "aggregation-across"
		value: string
		options: ReadonlyArray<MetricsAggregationOption>
	}>,
	label: string,
	tail: ReadonlyArray<Content>,
) =>
	PanelSelectView(h, {
		id: `${select.field}:${query.id}`,
		value: select.value,
		options: select.options,
		onPick: (value) => Msg.ChangedSelect({ select: select.field, value }),
		size: "sm",
		className: "w-24",
		ariaLabel: SELECT_LABELS[select.field],
		toView: (parts) =>
			h.div
				.class("flex items-center gap-2 flex-wrap")
				.children(
					Eyebrow(h, { className: "shrink-0" }, [label]),
					parts,
					tail,
					AggregationWarning(h, select.options, select.value),
				),
	})

// Histogram buckets merge across series; there is no per-series value to combine.
const isHistogram = (query: MetricsQuery): boolean =>
	query.metricType === "histogram" || query.metricType === "exponential_histogram"

const isMetricsMetric = Schema.is(MetricsMetric)

/** The across-series default for the aggregation; an unknown one sums, as the engine does. */
const spaceDefaultOf = (aggregation: string) =>
	isMetricsMetric(aggregation) ? defaultSpaceAggregation(aggregation) : "sum"

export const MetricsBody = (
	h: H,
	props: QueryPanelProps,
	model: QueryPanelModel,
	query: MetricsQuery,
): View.Children<Msg, ReadWhereKeyValues> => [
	Picker(h, props, query),
	WhereClauseEditor(h, props, model, { placeholder: 'service.name = "my-service"', className: "relative" }),
	AggregationRow(
		h,
		query,
		{
			field: "aggregation",
			value: query.aggregation,
			options: getMetricsAggregations(
				query.metricType,
				query.isMonotonic,
				temporalitiesOf(props, query),
			),
		},
		"Aggregate within time series",
		[
			Typography(h, { size: "xs", tone: "muted" }).children("every"),
			TextInput(h, {
				id: `step-${query.id}`,
				value: query.stepInterval,
				placeholder: props.intervalPlaceholder,
				className: "h-8 w-24 text-xs",
				field: "stepInterval",
			}),
			Typography(h, { size: "xs", tone: "muted" }).children("seconds"),
		],
	),
	isHistogram(query)
		? h.div
				.class("flex items-center gap-2 flex-wrap")
				.children(
					Eyebrow(h, { className: "shrink-0" }, ["Merge histograms"]),
					Typography(h, { size: "xs", tone: "muted" }).children("by"),
					GroupByFields(h, props, query),
				)
		: AggregationRow(
				h,
				query,
				{
					field: "aggregation-across",
					value: query.spaceAggregation ?? spaceDefaultOf(query.aggregation),
					options: SPACE_OPTIONS,
				},
				"Aggregate across time series",
				[Typography(h, { size: "xs", tone: "muted" }).children("by"), GroupByFields(h, props, query)],
			),
]
