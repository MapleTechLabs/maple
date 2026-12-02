// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The editor's preview tile: it reads its planned request (and a stat's trend) and keeps its charts'
 * interaction state and its table sort, so the editor holds neither.
 */
import { DashboardWidgetSchema } from "@maple/domain/http"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { AsyncData } from "foldkit"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { dataStateOf, type RequestSlots } from "../../../../page/dashboards/kit/data-state"
import { TableSort } from "../../../../page/dashboards/kit/tiles"
import { type WidgetFailure, WidgetGate } from "../../../../page/dashboards/kit/widget-data"
import { ReadWidgetPreview } from "../../../queries/dashboard-widget"
import { widgetTile } from "../kit/tiles"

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

const PreviewModel = Schema.Struct({ chart: Chart.Model, sparklineChart: Chart.Model, tableSort: TableSort })

export const WidgetPreviewEvents = UiSchema.TaggedEnum({
	/** The request failed (its message) or answered (`null`). */
	ChangedFailure: { message: Schema.NullOr(Schema.String) },
})

const PreviewMessage = UiSchema.TaggedEnum({
	ChangedData: { message: Schema.NullOr(Schema.String) },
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
						})
					: AsyncResult.isSuccess(result)
						? PreviewMessage.ChangedData({ message: null })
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
		$.set({ chart: Chart.init(), sparklineChart: Chart.init(), tableSort: { key: null, dir: "desc" } }),
	update: {
		ChangedData: ($, { message }) => $.emit(WidgetPreviewEvents.ChangedFailure({ message })),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
		GotSparklineChartMessage: ($, { message }) =>
			$.evolve({ sparklineChart: Chart.update($.model.sparklineChart, message).model }),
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
