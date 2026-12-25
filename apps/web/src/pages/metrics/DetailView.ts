/** A metric's page body, as `page/metrics/detail/view*`: the actions, the query row and the panels. */
import type { Html } from "effect/ui/html"
import type { MetricExemplarRow } from "@maple/domain/http"
import { examplePromqlFor, promqlNamesFor } from "@maple/query-client/promql"
import {
	buildTimeseriesQuerySpec,
	getMetricsAggregations,
	type MetricsQueryDraft,
} from "@maple/query-client/query-builder"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import type { TimeseriesAxisSpec } from "@maple/views/charts/chart-spec"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ExemplarOverlay } from "@maple/views/kit/charts/ExemplarOverlay"
import { HeatmapChart } from "@maple/views/kit/charts/HeatmapChart"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { CopyButtonView, type CopyStatus } from "@maple/views/kit/CopyButton"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { BackdropBar } from "@maple/views/kit/Meter"
import { MetricTemporalityBadge, MetricTypeBadge } from "@maple/views/kit/MetricType"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, SelectView } from "@maple/views/kit/Select"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	RowLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { chartUnitFromOtel } from "@maple/views/lib/otel-units"
import { chartFrameClass } from "@maple/views/kit/chart-frame.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../route"
import {
	AggregationItem,
	aggregationEntries,
	AggregationWarning,
} from "../../kit/query-builder/aggregation-options"
import { panelWarningsOf, WarningList } from "../../kit/query-panel/QueryPanel"
import { WhereFieldEvents, WhereFieldNoDeps } from "../../kit/WhereField"
import type {
	AttributeKeyRow,
	BreakdownRow,
	MetricDistribution,
	MetricScopeRow,
	MetricTimeseries,
} from "../../queries/metric-detail"
import {
	breakdownAggregation,
	breakdownGroupBy,
	type CatalogSummary,
	chartQuery,
	currentSeriesRows,
	GROUP_BY_SERIES_LIMIT,
	groupByFields,
	keepsMetricUnit,
	queryLabel,
	seriesLabels,
} from "./detail-derive"
import { MetricDetailMessage } from "./detail-messages"
import {
	bucketMs,
	chartExemplars,
	distributionCells,
	exemplarDots,
	exemplarKey,
	exemplarsFitChart,
	exemplarTime,
	isHistogramType,
	lineValuesByMs,
	timeGrid,
	valueFormat,
} from "./exemplars"

type H = Html.H<MetricDetailMessage>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** The "no breakdown" item, shown as its label. */
export const GROUP_BY_NONE_LABEL = "Everything (no breakdown)"
export const AGGREGATION_SELECT_ID = "metric-aggregation"
export const COMPARISON_SELECT_ID = "metric-comparison"
export const WHERE_TEXTAREA_ID = "metric-where-clause"

const COMPARISON_ENTRIES = [
	{ _tag: "Item" as const, item: { value: "none", label: "None" } },
	{ _tag: "Item" as const, item: { value: "previous_period", label: "Previous period" } },
]

/** What the body draws from: the URL's choices, the reads, the charts and the drafts. */
export type DetailState = Readonly<{
	metricName: string
	display: "line" | "distribution"
	groupBy: string
	breakdownKey: string
	/** Whether the line chart also draws the window before this one. */
	comparison: "none" | "previous_period"
	window: Readonly<{ startTime: string; endTime: string }> | null
	nowMs: number
	timeZone: string
	whereInput: string
	stepInput: string
	chart: Chart.Model
	distributionChart: Chart.Model
	/** The picked heatmap cell's key, while that cell is still drawn. */
	selectedCell: string | null
	copyLinkStatus: CopyStatus
	attributeKeys: Read<ReadonlyArray<AttributeKeyRow>>
	/** The keys of the resources emitting the metric; a failed read only leaves them out. */
	resourceKeys: Read<ReadonlyArray<AttributeKeyRow>>
	scopes: Read<ReadonlyArray<MetricScopeRow>>
	timeseries: Read<MetricTimeseries>
	breakdown: Read<ReadonlyArray<BreakdownRow>>
	exemplars: Read<ReadonlyArray<MetricExemplarRow>>
	cellExemplars: Read<ReadonlyArray<MetricExemplarRow>>
	distribution: Read<MetricDistribution>
	/** The theme's colours once the chart library loaded; `null` until both are in. */
	theme: ThemeColors | null
}>

/** A read as the Foldkit page's `AsyncData` read it: none yet, failed, or its value. */
export const matchRead = <A, B>(
	result: Read<A>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})

const dataOf = <A>(result: Read<A>): Option.Option<A> =>
	AsyncResult.isSuccess(result) ? Option.some(result.value) : Option.none()

const Label = (h: H, text: string) =>
	Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(text)

/** The explorer's way out: a dashboard widget, an alert rule, or a shared link. */
export const GraduationActions = (h: H, state: DetailState) =>
	HStack(h, { align: "stretch", justify: "end" }).children(
		// Wraps on a phone: a justified-end row that cannot fit pushes its first button off the left edge.
		HStack(h, { gap: "2", wrap: true, justify: "end", shrink: true }).children(
			Button(h, { variant: "outline", size: "sm" }, [
				Icon(h, "GridSquareCirclePlusIcon"),
				"Add to dashboard",
			]).on("click", MetricDetailMessage.ClickedAddToDashboard()),
			Button(h, { variant: "outline", size: "sm" }, [Icon(h, "BellIcon"), "Create alert"]).on(
				"click",
				MetricDetailMessage.ClickedCreateAlert(),
			),
			CopyButtonView(h, {
				status: state.copyLinkStatus,
				label: "Link",
				idleLabel: "Copy link",
				idleIcon: "LinkIcon",
				variant: "outline",
			}).on("click", MetricDetailMessage.ClickedCopyLink()),
		),
	)

const keysOf = (read: Read<ReadonlyArray<AttributeKeyRow>>): ReadonlyArray<string> =>
	Option.match(dataOf(read), {
		onNone: () => [],
		onSome: (rows) => Arr.map(rows, (row) => row.attributeKey),
	})

const scopedKeys = (state: DetailState): ReadonlyArray<string> => keysOf(state.attributeKeys)

const TEXTAREA_CLASS = "min-h-8 resize-y text-base sm:text-xs"

/** The where clause with its suggestions; it commits to the URL 400 ms after the last edit. */
const WhereClause = (h: H, state: DetailState, summary: CatalogSummary) =>
	WhereFieldNoDeps(h, {
		props: {
			id: WHERE_TEXTAREA_ID,
			value: state.whereInput,
			ariaLabel: `Where clause for ${state.metricName}`,
			placeholder: 'attr.http.route = "/api/users"',
			rows: 1,
			className: "flex-1",
			textareaClassName: TEXTAREA_CLASS,
			dataSource: "metrics",
			values: { attributeKeys: [...scopedKeys(state)] },
			lookups: {
				attr: { _tag: "Metric", metricName: summary.metricName, metricType: summary.metricType },
				resource: null,
			},
		},
		onEmit: (event) =>
			WhereFieldEvents.match(event, {
				RequestedExpression: ({ expression }) => MetricDetailMessage.RequestedWhere({ expression }),
				PressedEnterWithoutList: () => MetricDetailMessage.SubmittedWhere(),
			}),
	})

/** What the query leaves out of the applied where and step, said beside them. */
const draftWarnings = (draft: MetricsQueryDraft): ReadonlyArray<string> =>
	panelWarningsOf(buildTimeseriesQuerySpec(chartQuery(draft)).warnings)

/** The structured query row: aggregation, where, group-by, step. */
export const QueryControls = (
	h: H,
	state: DetailState,
	summary: CatalogSummary,
	draft: MetricsQueryDraft,
) => {
	const { aggregation } = draft
	const options = getMetricsAggregations(summary.metricType, summary.isMonotonic, summary.temporalities)
	const entries = aggregationEntries(options)
	const groupByItems = [
		GROUP_BY_NONE_LABEL,
		...groupByFields(scopedKeys(state), keysOf(state.resourceKeys)),
	]
	return Panel(h, { className: "flex-row flex-wrap items-start gap-x-4 gap-y-2 p-3" }).children(
		Select(h, {
			key: AGGREGATION_SELECT_ID,
			props: { id: AGGREGATION_SELECT_ID, value: aggregation, entries },
			onEmit: { ChangedValue: ({ value }) => MetricDetailMessage.PickedAggregation({ value }) },
			view: (select) =>
				HStack(h, { gap: "2" }).children(
					Label(h, "Aggregate"),
					SelectView(h, select, {
						entries,
						size: "sm",
						ariaLabel: "Aggregation",
						className: "w-28 text-xs",
						renderItem: (option) => AggregationItem(h, options, option.value, option.label),
					}),
				),
		}),
		HStack(h, { gap: "2", align: "center", grow: true, className: "min-w-64" }).children(
			Label(h, "Where"),
			WhereClause(h, state, summary),
		),
		Combobox(h, {
			key: `metric-group-by-${state.groupBy}`,
			props: { id: "metric-group-by", mode: "single", items: groupByItems, selected: [state.groupBy] },
			onEmit: (event) =>
				event._tag === "ChangedValue" && event.value !== ""
					? MetricDetailMessage.PickedGroupBy({ value: event.value })
					: undefined,
			view: (combobox) => {
				const parts = ComboboxView(h, combobox, {
					items: groupByItems,
					ariaLabel: "Group by",
					placeholder: "Search fields…",
					emptyText: "",
					className: "h-8 w-52 text-xs",
				})
				return HStack(h, { gap: "2" }).children(Label(h, "Group by"), parts.field, parts.rest)
			},
		}),
		HStack(h, { gap: "2" }).children(
			Label(h, "Every"),
			Input(h, { id: "metric-step-interval", className: "h-8 w-20 text-base sm:text-xs" })
				.attrs({ "aria-label": "Step interval", placeholder: "Auto" })
				.value(state.stepInput)
				.on("input", ({ value }) => MetricDetailMessage.ChangedStepInput({ value }))
				.on("blur", MetricDetailMessage.CommittedStepInput())
				.on(
					"keydown",
					({ key }) => (key === "Enter" ? MetricDetailMessage.CommittedStepInput() : undefined),
					{
						preventDefault: true,
					},
				),
			Typography(h, { size: "xs", tone: "muted" }).children("sec"),
		),
		AggregationWarning(h, options, aggregation),
		h.div.class("basis-full empty:hidden").children(WarningList(h, draftWarnings(draft))),
	)
}

/** The chart's second series: the same query over the window just before this one. */
const CompareSelect = (h: H, state: DetailState) =>
	Select(h, {
		key: COMPARISON_SELECT_ID,
		props: { id: COMPARISON_SELECT_ID, value: state.comparison, entries: COMPARISON_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => MetricDetailMessage.PickedComparison({ value }) },
		view: (select) =>
			HStack(h, { gap: "2" }).children(
				Label(h, "Compare"),
				SelectView(h, select, {
					entries: COMPARISON_ENTRIES,
					size: "sm",
					ariaLabel: "Compare",
					className: "w-36 text-xs",
				}),
			),
	})

/** A histogram's chart choice: its aggregation's line, or the bucket heatmap. */
const DisplayToggle = (h: H, state: DetailState) =>
	SegmentedSelect<"line" | "distribution", MetricDetailMessage>(h, {
		ariaLabel: "Chart",
		size: "xs",
		value: state.display,
		options: [
			{ value: "line", label: "Line" },
			{ value: "distribution", label: "Distribution" },
		],
		onChange: (display) => MetricDetailMessage.ChangedChartDisplay({ display }),
	})

/** The exemplars the chart draws, one per time bucket. */
const exemplarRows = (state: DetailState): ReadonlyArray<MetricExemplarRow> =>
	chartExemplars(Option.getOrElse(dataOf(state.exemplars), () => []))

/** Dots over the line chart, once it reported its plot, when its line reads in an observation's unit. */
const ExemplarDots = (
	h: H,
	state: DetailState,
	aggregation: string,
	metricType: string,
	unit: string | undefined,
) => {
	const rows = exemplarRows(state)
	if (rows.length === 0 || !exemplarsFitChart(aggregation, metricType)) return null
	return Option.match(state.chart.plot, {
		onNone: () => null,
		onSome: (plot) =>
			ExemplarOverlay(h, {
				plot,
				dots: exemplarDots(
					rows,
					valueFormat(unit),
					state.timeZone,
					lineValuesByMs(
						Option.match(dataOf(state.timeseries), {
							onNone: () => [],
							onSome: (series) => currentSeriesRows(series.rows, series.previousSeries),
						}),
					),
				),
				activeMs: Option.getOrUndefined(Option.map(state.chart.activeKey, bucketMs)),
				onSelect: (key) =>
					Option.match(
						Arr.findFirst(rows, (candidate) => exemplarKey(candidate) === key),
						{
							onNone: () => MetricDetailMessage.ClearedCellSelection(),
							onSome: (exemplar) =>
								MetricDetailMessage.ClickedExemplar({
									traceId: exemplar.traceId,
									spanId: exemplar.spanId,
									timestamp: exemplar.timestamp,
								}),
						},
					),
			}),
	})
}

/** The line's highest value, 0 before it loaded. */
const lineMax = (state: DetailState): number =>
	Option.match(dataOf(state.timeseries), {
		onNone: () => 0,
		onSome: ({ rows }) =>
			Num.ReducerMax.combineAll([
				0,
				...Arr.flatMap(rows, (row) =>
					Arr.filter(Rec.values(row), (value): value is number => typeof value === "number"),
				),
			]),
	})

/** How far above the line the axis stretches for exemplars; higher ones pin to the top edge. */
const STRETCH_OVER_LINE = 4

/**
 * The line chart's axis when dots show: stretched to the highest exemplar so it stays on the
 * plot, but at most a few times the line's own top, so one outlier cannot flatten the line.
 */
const exemplarAxis = (
	state: DetailState,
	aggregation: string,
	metricType: string,
): TimeseriesAxisSpec | undefined => {
	const rows = exemplarRows(state)
	if (rows.length === 0 || !exemplarsFitChart(aggregation, metricType)) return undefined
	const highest = Num.ReducerMax.combineAll(Arr.map(rows, (row) => row.value))
	const top = lineMax(state)
	return {
		thresholds: [],
		logScale: false,
		softMin: null,
		softMax: top > 0 ? Num.ReducerMin.combine(highest, Num.multiply(top, STRETCH_OVER_LINE)) : highest,
		fitYAxisToData: false,
	}
}

const LineBody = (h: H, state: DetailState, draft: MetricsQueryDraft, unit: string) =>
	matchRead(state.timeseries, {
		onEmpty: () => ChartSkeleton(h, "area"),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load metric data",
				onRetry: MetricDetailMessage.ClickedRetryChart(),
			}),
		onData: ({ rows, previousSeries }) =>
			rows.length === 0
				? EmptyMessage(h, {
						className: hstackClass({ justify: "center", className: "h-full" }),
					}).children("No datapoints match this query in this window")
				: state.theme === null
					? ChartSkeleton(h, "area")
					: h.div.class("relative h-full min-h-0 w-full").children(
							AreaChart(h, {
								model: state.chart,
								onMessage: (message) => MetricDetailMessage.GotChartMessage({ message }),
								chartId: "metric-explorer",
								ariaLabel: queryLabel(draft),
								data: rows,
								theme: state.theme,
								unit: chartUnitFromOtel(unit, draft.metricName),
								timeZone: state.timeZone,
								nowMs: state.nowMs,
								className: chartFrameClass("fill"),
								showTooltip: true,
								// Two windows of one series need naming as much as a breakdown does.
								legend:
									draft.groupBy.length > 0 || state.comparison !== "none"
										? "visible"
										: "hidden",
								reportPlot: true,
								seriesLabels: seriesLabels(rows, draft, previousSeries),
								axis: exemplarAxis(state, draft.aggregation, draft.metricType),
							}),
							// Beside the chart, not in its inputs: the dots' clicks bind to this page,
							// and the chart fills this box, so the plot geometry lines up as is.
							ExemplarDots(
								h,
								state,
								draft.aggregation,
								draft.metricType,
								chartUnitFromOtel(unit, draft.metricName),
							),
						),
	})

/** The bucket heatmap: time across, value buckets up, observations as colour. A cell picks exemplars. */
const DistributionBody = (h: H, state: DetailState, unit: string | undefined) =>
	matchRead(state.distribution, {
		onEmpty: () => ChartSkeleton(h, "area"),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load the distribution",
				onRetry: MetricDetailMessage.ClickedRetryChart(),
			}),
		onData: (distribution) => {
			if (distribution.rows.length === 0)
				return EmptyMessage(h, {
					className: hstackClass({ justify: "center", className: "h-full" }),
				}).children("No bucketed observations in this window")
			if (state.theme === null) return ChartSkeleton(h, "area")
			const { cells, labels } = distributionCells(distribution.rows, valueFormat(unit))
			const xDomain =
				state.window === null ? undefined : timeGrid(state.window, distribution.bucketSeconds)
			return HeatmapChart(h, {
				model: state.distributionChart,
				onMessage: (message) => MetricDetailMessage.GotDistributionChartMessage({ message }),
				chartId: "metric-distribution",
				data: cells,
				yLabels: labels,
				xDomain,
				theme: state.theme,
				timeZone: state.timeZone,
				// A flame ramp: low counts and outliers stay distinct from the bulk.
				colorScale: "magma",
				scaleType: "log",
				className: chartFrameClass("fill"),
			})
		},
	})

/** The cap runs in SQL, so it is flagged only when a grouped result reached it. */
const isCapped = (state: DetailState, draft: MetricsQueryDraft): boolean =>
	draft.groupBy.length > 0 &&
	Option.match(dataOf(state.timeseries), {
		onNone: () => false,
		onSome: ({ rows, previousSeries }) =>
			new Set(
				Arr.flatMap(rows, (row) =>
					Arr.filter(
						Rec.keys(row),
						(key) => key !== "bucket" && !Arr.contains(previousSeries, key),
					),
				),
			).size >= GROUP_BY_SERIES_LIMIT,
	})

/** Why the compared window is missing beside a chart that loaded; null when it is there. */
const comparisonErrorOf = (state: DetailState): string | null =>
	Option.match(dataOf(state.timeseries), {
		onNone: () => null,
		onSome: (series) => series.comparisonError,
	})

export const MetricChart = (h: H, state: DetailState, draft: MetricsQueryDraft, declaredUnit: string) => {
	// A count of a seconds metric is a number of observations, not a duration.
	const unit = keepsMetricUnit(draft.aggregation) ? declaredUnit : ""
	const isHistogram = isHistogramType(draft.metricType)
	const showsDistribution = isHistogram && state.display === "distribution"
	const label = showsDistribution ? `distribution(${draft.metricName})` : queryLabel(draft)
	const capped = !showsDistribution && isCapped(state, draft)
	const comparisonError = showsDistribution ? null : comparisonErrorOf(state)
	const notes =
		capped || unit !== "" || comparisonError !== null
			? HStack(h, {
					gap: "3",
					as: "span",
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(
					// The chart still shows this window; only the line beside it is missing.
					comparisonError !== null &&
						Typography(h, { tone: "warning" })
							.attr("title", comparisonError)
							.children("Couldn't load the previous period"),
					capped && h.span.children(`Top ${GROUP_BY_SERIES_LIMIT} series`),
					unit !== "" && h.span.children("unit: ", unit),
				)
			: undefined
	return Panel(h).children(
		PanelHeader(h, {
			title: Typography(h, { mono: true }).attr("title", label).children(label),
			action: HStack(h, { gap: "3", align: "center" }).children(
				notes ?? null,
				// The heatmap has no series to set a second window beside.
				!showsDistribution && CompareSelect(h, state),
				isHistogram && DisplayToggle(h, state),
			),
			divided: false,
			className: "px-3 pt-2.5",
		}),
		h.div
			.class("h-80 p-3")
			.children(
				showsDistribution
					? DistributionBody(h, state, chartUnitFromOtel(declaredUnit, draft.metricName))
					: LineBody(h, state, draft, unit),
			),
	)
}

/** Rows the table lists; a picked heatmap cell lists the rest. */
const TABLE_ROWS = 10

const ExemplarTable = (
	h: H,
	rows: ReadonlyArray<MetricExemplarRow>,
	unit: string | undefined,
	timeZone: string,
) => {
	const format = valueFormat(unit)
	return Table(h, { size: "sm", ariaLabel: "Exemplars" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Time"]),
				TableHead(h, ["Value"], "text-right"),
				TableHead(h, ["Service"]),
				TableHead(h, ["Trace"], "hidden md:table-cell"),
			),
		),
		TableBody(h).children(
			Arr.map(rows, (row) =>
				TableRow(h)
					.key(exemplarKey(row))
					.children(
						TableCell(h).children(
							RowLink(h, {
								href: hrefOf(
									AppRoute.Trace({
										traceId: row.traceId,
										search: { spanId: row.spanId, t: row.timestamp },
									}),
								),
								label: `Open the trace behind ${format(row.value)}`,
							}).children(
								Typography(h, { numeric: true, size: "xs" }).children(
									exemplarTime(row.timestamp, timeZone),
								),
							),
						),
						NumericTableCell(h).children(
							Typography(h, { numeric: true, size: "xs" }).children(format(row.value)),
						),
						TruncatedTableCell(h).children(
							ServiceLabel(h, { serviceName: row.serviceName, size: "xs" }),
						),
						// The row links to its trace already; narrow screens drop the id.
						TableCell(h, "hidden md:table-cell").children(
							Typography(h, { mono: true, size: "xs", tone: "muted" })
								.attr("title", row.traceId)
								.children(Str.slice(0, 16)(row.traceId)),
						),
					),
			),
		),
	)
}

/** The traces behind the metric's highest values, or the picked heatmap cell's traces. */
export const ExemplarsPanel = (
	h: H,
	state: DetailState,
	unit: string | undefined,
	showsDistribution: boolean,
) => {
	const cell = showsDistribution ? state.selectedCell : null
	const source = cell === null ? state.exemplars : state.cellExemplars
	return Panel(h).children(
		PanelHeader(h, {
			title: "Exemplars",
			action:
				cell === null
					? Typography(h, { size: "xs", tone: "muted" }).children(
							showsDistribution
								? "Pick a cell to see the traces in it"
								: "Traces recorded with the highest values",
						)
					: HStack(h, { gap: "2", align: "center" }).children(
							Typography(h, { size: "xs", tone: "muted" }).children("In the picked cell"),
							Button(h, { variant: "ghost", size: "xs" }, ["Show all"]).on(
								"click",
								MetricDetailMessage.ClearedCellSelection(),
							),
						),
		}),
		matchRead(source, {
			onEmpty: () =>
				h.div.class("p-3").children(SkeletonList(h, { rows: 4, rowClassName: "h-6", gap: "2" })),
			onFailure: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load exemplars",
					variant: "inline",
					onRetry: MetricDetailMessage.ClickedRetryChart(),
					className: "p-3",
				}),
			onData: (rows) => {
				if (rows.length === 0)
					return EmptyMessage(h, { className: "p-6" }).children(
						cell === null
							? "No exemplars in this window. SDKs record them on histograms and sums when a sampled span is active."
							: "No exemplars were recorded in this cell.",
					)
				const shown = Arr.take(rows, TABLE_ROWS)
				return VStack(h, { gap: "0" }).children(
					ExemplarTable(h, shown, unit, state.timeZone),
					rows.length > shown.length &&
						Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "px-3 py-2",
						}).children(
							`The ${shown.length} highest of ${countLabel(rows.length, "exemplar")}; the chart marks the highest in each bucket.`,
						),
				)
			},
		}),
	)
}

const BreakdownBars = (h: H, state: DetailState, filterKey: string, format: (value: number) => string) =>
	matchRead(state.breakdown, {
		onEmpty: () => SkeletonList(h, { rows: 5, rowClassName: "h-6", gap: "2" }),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load breakdown",
				variant: "inline",
				onRetry: MetricDetailMessage.ClickedRetryChart(),
			}),
		onData: (rows) => {
			if (rows.length === 0)
				return EmptyMessage(h).children("No values for this attribute in this window")
			const max = Num.ReducerMax.combineAll(Arr.map(rows, (row) => row.value))
			return h.div.class("space-y-1").children(
				Arr.map(rows, (row) =>
					Pressable(h, {
						className:
							"group relative flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1 text-left hover:bg-surface-sunken active:bg-surface-sunken",
					})
						.key(row.name)
						.on(
							"click",
							MetricDetailMessage.ClickedBreakdownValue({
								groupBy: filterKey,
								value: row.name,
							}),
						)
						.children(
							BackdropBar(h, {
								value: row.value,
								max,
								className: "inset-y-0.5 left-0 bg-primary-a2 group-hover:bg-primary-a3",
							}),
							h.span.class("sr-only").children("Filter to ", filterKey, " = "),
							TruncatedText(h, {
								text: row.name,
								mono: true,
								className: "relative z-10 text-xs",
							}),
							h.span
								.class("relative z-10 shrink-0 text-xs text-muted-foreground tabular-nums")
								.children(format(row.value)),
						),
				),
			)
		},
	})

/** Top values of one attribute; each bar narrows the where clause. */
export const MetricBreakdown = (h: H, state: DetailState, draft: MetricsQueryDraft, declaredUnit: string) => {
	const filterKey = breakdownGroupBy(state.breakdownKey)
	const aggregation = breakdownAggregation(draft.aggregation)
	// A count or rate of a seconds metric is not a duration.
	const format = valueFormat(
		keepsMetricUnit(aggregation) ? chartUnitFromOtel(declaredUnit, draft.metricName) : undefined,
	)
	// The chart's group-by fields: qualified, so a datapoint key cannot pass for a resource's.
	const items = groupByFields(scopedKeys(state), keysOf(state.resourceKeys))
	return Panel(h).children(
		PanelHeader(h, {
			title: `Top values · ${aggregation} per value`,
			action: Combobox(h, {
				key: `metric-breakdown-key-${state.breakdownKey}`,
				props: { id: "metric-breakdown-key", mode: "single", items, selected: [filterKey] },
				onEmit: (event) =>
					event._tag === "ChangedValue" && event.value !== ""
						? MetricDetailMessage.PickedBreakdownKey({ value: event.value })
						: undefined,
				view: (combobox) => {
					const parts = ComboboxView(h, combobox, {
						items,
						ariaLabel: "Break down by",
						placeholder: "Break down by…",
						emptyText: "",
						className: "h-7 w-52 text-xs",
					})
					return h.div.class("contents").children(parts.field, parts.rest)
				},
			}),
		}),
		h.div.class("p-3").children(BreakdownBars(h, state, filterKey, format)),
	)
}

/** One line of a metadata list: a name, and what is known about it. */
const MetadataRow = (h: H, name: string, detail: string) =>
	HStack(h, { gap: "2", align: "center", justify: "between", as: "li", className: "text-xs" })
		.key(`${name}\u0000${detail}`)
		.children(
			Typography(h, { mono: true, truncate: true }).attr("title", name).children(name),
			detail !== "" &&
				Typography(h, { tone: "muted", mono: true, className: "shrink-0" }).children(detail),
		)

const KeysList = (
	h: H,
	read: Read<ReadonlyArray<AttributeKeyRow>>,
	text: Readonly<{ failure: string; empty: string }>,
) =>
	matchRead(read, {
		onEmpty: () => Skeleton(h, { className: "h-12 w-full" }),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: text.failure,
				variant: "inline",
				className: "py-1",
				onRetry: MetricDetailMessage.ClickedRetryChart(),
			}),
		onData: (rows) =>
			rows.length === 0
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text.empty)
				: h.ul
						.class("space-y-1")
						.children(
							Arr.map(rows, (row) =>
								MetadataRow(h, row.attributeKey, formatNumber(row.usageCount)),
							),
						),
	})

/** Scopes the panel lists; a metric rarely has more than one or two. */
const SCOPE_ROWS = 5

/** The libraries that record the metric, each with its version; a datapoint sent without one is left out. */
const ScopesList = (h: H, state: DetailState) =>
	matchRead(state.scopes, {
		onEmpty: () => Skeleton(h, { className: "h-5 w-full" }),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load the instrumentation scope",
				variant: "inline",
				onRetry: MetricDetailMessage.ClickedRetryChart(),
				className: "py-1",
			}),
		onData: (rows) => {
			const named = Arr.filter(rows, (row) => row.name !== "")
			if (named.length === 0)
				return Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"No instrumentation scope was recorded with this metric.",
				)
			const shown = Arr.take(named, SCOPE_ROWS)
			return VStack(h, { gap: "1" }).children(
				h.ul
					.class("space-y-1")
					.children(Arr.map(shown, (row) => MetadataRow(h, row.name, row.version))),
				named.length > shown.length &&
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`and ${countLabel(Num.subtract(named.length, shown.length), "more scope")}`,
					),
			)
		},
	})

const SectionTitle = (h: H, text: string) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

const OutlineBadge = (h: H, text: string) =>
	Badge(h, { variant: "outline", size: "xs", mono: true, className: "max-w-full" })
		.attr("title", text)
		.children(Typography(h, { truncate: true, className: "min-w-0" }).children(text))

/** The metric's PromQL names and a query to start from, ready to copy. */
const PromqlSection = (h: H, summary: CatalogSummary) => {
	const metric = {
		metricName: summary.metricName,
		metricType: summary.metricType,
		isMonotonic: summary.isMonotonic,
		unit: summary.unit,
	}
	const example = examplePromqlFor(metric)
	return VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children("PromQL"),
		HStack(h, { gap: "1.5", wrap: true }).children(
			Arr.map(promqlNamesFor(metric), (name) => OutlineBadge(h, name)),
		),
		example !== undefined &&
			CopyableField(h, {
				id: "metric-promql-example",
				label: "Example query",
				value: example,
				copyLabel: "Copy query",
			}),
	)
}

/** The metric's type, unit, PromQL names, counts, services, instrumentation scope and attribute keys. */
export const MetadataPanel = (h: H, state: DetailState, summary: CatalogSummary) =>
	Panel(h, { className: "gap-4 p-3" }).children(
		h.div
			.class("space-y-2")
			.children(
				HStack(h, { gap: "2", wrap: true }).children(
					MetricTypeBadge(h, summary.metricType),
					MetricTemporalityBadge(h, summary.temporalities, "xs"),
					summary.unit !== "" &&
						Badge(h, { variant: "outline", size: "xs", mono: true }).children(summary.unit),
					summary.metricType === "sum" &&
						Badge(h, { variant: "outline", size: "xs" }).children(
							summary.isMonotonic ? "monotonic" : "non-monotonic",
						),
				),
				summary.description !== "" &&
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(summary.description),
			),
		PromqlSection(h, summary),
		KeyValueList(h, { className: "gap-2" }).children(
			KeyValue(h, { label: "Datapoints in range" }, [formatNumber(summary.dataPointCount)]),
			KeyValue(h, { label: "First seen" }, [
				Timestamp(h, {
					value: summary.firstSeen,
					timeZone: state.timeZone,
					nowMs: state.nowMs,
					withYear: true,
				}),
			]),
			KeyValue(h, { label: "Last seen" }, [
				Timestamp(h, {
					value: summary.lastSeen,
					timeZone: state.timeZone,
					nowMs: state.nowMs,
					withYear: true,
				}),
			]),
		),
		summary.services.length > 0 &&
			h.div
				.class("space-y-1.5")
				.children(
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Emitted by ",
						countLabel(summary.services.length, "service"),
					),
					HStack(h, { gap: "1.5", align: "stretch", wrap: true }).children(
						Arr.map(summary.services, (service) => OutlineBadge(h, service)),
					),
				),
		h.div.class("space-y-1.5").children(SectionTitle(h, "Instrumentation scope"), ScopesList(h, state)),
		h.div.class("space-y-1.5").children(
			SectionTitle(h, "Attributes"),
			KeysList(h, state.attributeKeys, {
				failure: "Couldn't load attribute keys",
				empty: "This metric has no datapoint attributes.",
			}),
		),
		h.div.class("space-y-1.5").children(
			SectionTitle(h, "Resource attributes"),
			KeysList(h, state.resourceKeys, {
				failure: "Couldn't load resource attribute keys",
				empty: "No resource attributes were recorded with this metric.",
			}),
		),
	)
