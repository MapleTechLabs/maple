/**
 * The editor's preview tile: it reads its planned request (and a stat's trend) and keeps its charts'
 * interaction state and its table sort, so the editor holds neither.
 */
import { DashboardWidgetSchema } from "@maple/domain/http"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import * as AsyncData from "@maple/views/data/async-data"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { dataStateOf, type RequestSlots } from "../model/kit/data-state"
import { PlannedRequest, readWindowOf, type WidgetFailure, WidgetGate } from "../model/kit/widget-data"
import { ReadWidgetPreview } from "../../../queries/dashboard-widget"
import { TableSort, widgetTile } from "../kit/tiles"

export const WidgetPreviewProps = Schema.Struct({
	widget: DashboardWidgetSchema,
	/** What the preview asked for; `null` until the clock is read. */
	gate: Schema.NullOr(WidgetGate),
	/** A stat's trend series, asked for beside it. */
	sparkGate: Schema.NullOr(WidgetGate),
	nowMs: Schema.NullOr(Schema.Number),
	timeZone: Schema.String,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
})
export type WidgetPreviewProps = typeof WidgetPreviewProps.Type

const PreviewModel = Schema.Struct({
	chart: Chart.Model,
	sparklineChart: Chart.Model,
	tableSort: TableSort,
	/** The request whose rows show: they stay while a changed one loads. */
	answered: Schema.NullOr(PlannedRequest),
})

export const WidgetPreviewEvents = UiSchema.TaggedEnum({
	/** The request failed (its message) or answered (`null`). */
	ChangedFailure: { message: Schema.NullOr(Schema.String) },
})

const PreviewMessage = UiSchema.TaggedEnum({
	ChangedData: { message: Schema.NullOr(Schema.String), isSettled: Schema.Boolean },
	GotChartMessage: { message: Chart.Message },
	GotSparklineChartMessage: { message: Chart.Message },
	ClickedSortColumn: { field: Schema.String, isText: Schema.Boolean },
})
type Msg = typeof PreviewMessage.Type

const DEFECT: WidgetFailure = { title: null, message: "The widget's data could not be read", kind: "runtime" }

type Args = { readonly props: WidgetPreviewProps }
const requestOf = (gate: WidgetPreviewProps["gate"]) => (gate?._tag === "Request" ? gate.request : undefined)

const PreviewDef = Html.component({
	name: "WidgetEditorPreview",
	props: WidgetPreviewProps,
	model: PreviewModel,
	message: PreviewMessage,
	events: WidgetPreviewEvents,
	queries: {
		data: {
			query: ReadWidgetPreview,
			args: ({ props }: Args) => requestOf(props.gate),
			onChange: (result) =>
				AsyncResult.isFailure(result)
					? PreviewMessage.ChangedData({
							message: AsyncResult.matchWithError(result, {
								onInitial: () => null,
								onError: (error) => error.message,
								onDefect: () => DEFECT.message,
								onSuccess: () => null,
							}),
							isSettled: false,
						})
					: AsyncResult.isSuccess(result)
						? PreviewMessage.ChangedData({ message: null, isSettled: !result.waiting })
						: undefined,
		},
		spark: { query: ReadWidgetPreview, args: ({ props }: Args) => requestOf(props.sparkGate) },
	},
})

/** An answer as the request slot the shared `dataStateOf` reads. */
const slotsOf = (
	gate: WidgetPreviewProps["gate"],
	data: AsyncResult.AsyncResult<unknown, WidgetFailure>,
): RequestSlots => {
	if (gate?._tag !== "Request") return {}
	const key = gate.request.key
	return {
		[key]: {
			key,
			data: AsyncResult.matchWithError(data, {
				onInitial: () => AsyncData.Loading(),
				onError: (error) => AsyncData.Failure({ error }),
				onDefect: () => AsyncData.Failure({ error: DEFECT }),
				onSuccess: ({ value }) => AsyncData.Success({ data: value }),
			}),
		},
	}
}

/** desc, then asc, then unsorted; text columns start ascending. */
const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

export const WidgetPreview = PreviewDef.make({
	init: ($) =>
		$.set({
			chart: Chart.init(),
			sparklineChart: Chart.init(),
			tableSort: { key: null, dir: "desc" },
			answered: null,
		}),
	update: {
		ChangedData: ($, { message, isSettled }) =>
			$.evolve({
				answered: isSettled ? (requestOf($.props.gate) ?? null) : $.model.answered,
			}).emit(WidgetPreviewEvents.ChangedFailure({ message })),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		GotSparklineChartMessage: ($, { message }) =>
			$.evolve({ sparklineChart: Chart.update($.model.sparklineChart, message) }),
		ClickedSortColumn: ($, { field, isText }) =>
			$.evolve({ tableSort: nextSort($.model.tableSort, field, isText) }),
	},
	view: (h, model) => {
		const props = h.props
		const widget = props.widget
		const sparkSource = widget.display.sparkline?.dataSource
		return widgetTile(
			h,
			{
				h,
				state: dataStateOf(slotsOf(props.gate, h.queries.data), widget, props.gate),
				isEdit: false,
				menu: null,
				isMenuOpen: false,
				hasGrip: false,
				configure: null,
				chart: model.chart,
				themeColors: props.themeColors,
				chartRuntime: props.chartRuntime,
				nowMs: props.nowMs,
				timeZone: props.timeZone,
				readWindow: readWindowOf(props.gate, model.answered),
				tableSort: model.tableSort,
				onChart: (message): Msg => PreviewMessage.GotChartMessage({ message }),
				onSort: (field, isText): Msg => PreviewMessage.ClickedSortColumn({ field, isText }),
				sparkline:
					props.sparkGate === null || sparkSource === undefined
						? null
						: dataStateOf(
								slotsOf(props.sparkGate, h.queries.spark),
								{ ...widget, dataSource: sparkSource },
								props.sparkGate,
							),
				sparklineChart: model.sparklineChart,
				onSparklineChart: (message): Msg => PreviewMessage.GotSparklineChartMessage({ message }),
			},
			widget,
		)
	},
})
