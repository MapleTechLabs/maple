/**
 * One tile of a shared board: it measures itself for the page's batched fetch and keeps its chart's
 * interaction state and its table sort. The answer comes down from the page, which sends tiles in
 * batches of four.
 */
import { ALL_VALUE, type VariableValues } from "@maple/query-client"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { Number as Num, Array as Arr, Effect, Option, Queue, Record as Rec, Schema, Stream } from "effect"
import { toPanelType } from "../dashboards/model/kit/chart-registry"
import type { WidgetDataState } from "../dashboards/model/kit/data-state"
import { TableSort, widgetTile } from "../dashboards/kit/tiles"
import { ShareWidget, WidgetState } from "./def"

export const ShareTileProps = Schema.Struct({
	widget: ShareWidget,
	/** The tile's answer; absent until its first batch goes out. */
	state: Schema.NullOr(WidgetState),
	nowMs: Schema.Number,
	timeZone: Schema.String,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	/** The variables the last answered batch resolved. */
	variables: Schema.Record(Schema.String, Schema.String),
})
export type ShareTileProps = typeof ShareTileProps.Type

export const ShareTileModel = Schema.Struct({ chart: Chart.Model, tableSort: TableSort })
export type ShareTileModel = typeof ShareTileModel.Type

export const ShareTileMessage = UiSchema.TaggedEnum({
	MeasuredTile: { maxDataPoints: Schema.Number },
	GotChartMessage: { message: Chart.Message },
	ClickedSortColumn: { field: Schema.String, isText: Schema.Boolean },
	ClickedRetry: {},
})
type Msg = typeof ShareTileMessage.Type

export const ShareTileEvents = UiSchema.TaggedEnum({
	/** The tile's width, as data points for its panel. */
	Measured: { maxDataPoints: Schema.Number },
	/** Try again on a failed tile: the page reads every tile again. */
	RequestedReload: {},
})

const quantize = (widthPx: number): Option.Option<number> =>
	!Number.isFinite(widthPx) || widthPx <= 0
		? Option.none()
		: Option.some(
				Num.ReducerMax.combine(100, Num.multiply(Math.floor(Num.divideUnsafe(widthPx, 100)), 100)),
			)

/** The tile's width on a 100 px grid, as data points for its panel (a bar per 6 px). */
export const WatchTile = Mount.makeStream(
	"share/WatchTile",
	{ args: { isBar: Schema.Boolean } },
	(element: HTMLElement, { isBar }) =>
		Stream.callback<Msg>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const report = (width: number) =>
						Option.map(quantize(width), (widthPx) =>
							Queue.offerUnsafe(
								queue,
								ShareTileMessage.MeasuredTile({
									maxDataPoints: Num.ReducerMax.combine(
										1,
										Math.floor(isBar ? Num.divideUnsafe(widthPx, 6) : widthPx),
									),
								}),
							),
						)
					report(element.getBoundingClientRect().width)
					const observer = new ResizeObserver((entries) =>
						Arr.forEach(entries, (entry) => report(entry.contentRect.width)),
					)
					observer.observe(element)
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)

const dataStateOf = (state: WidgetState | null): WidgetDataState => {
	if (state === null || state._tag === "Loading") return { _tag: "Loading" }
	if (state._tag === "Ready") return { _tag: "Ready", data: state.data }
	return { _tag: "Error", title: null, message: state.message, kind: state.kind }
}

/** Titles read "All" for an All selection, never the expansion, so no option list is needed. */
const variableValuesOf = (variables: ShareTileProps["variables"]): VariableValues =>
	Rec.fromEntries(
		Arr.map(Rec.toEntries(variables), ([name, value]) => [
			name,
			{ value, isAll: value === ALL_VALUE, options: [] },
		]),
	)

/** A column header click: a new column sorts by its natural direction, the same one flips then clears. */
const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

export const ShareTile = Html.component({
	name: "ShareTile",
	props: ShareTileProps,
	model: ShareTileModel,
	message: ShareTileMessage,
	events: ShareTileEvents,
}).make({
	init: ($) => $.set({ chart: Chart.init(), tableSort: { key: null, dir: "desc" } }),
	update: {
		MeasuredTile: ($, { maxDataPoints }) => $.emit(ShareTileEvents.Measured({ maxDataPoints })),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		ClickedRetry: ($) => $.emit(ShareTileEvents.RequestedReload()),
		ClickedSortColumn: ($, { field, isText }) =>
			$.evolve({ tableSort: nextSort($.model.tableSort, field, isText) }),
	},
	view: (h, model) => {
		const props = h.props
		const widget = props.widget
		const chartId = widget.display.chartId
		const panelType = toPanelType(widget.visualization, typeof chartId === "string" ? chartId : undefined)
		return h.div
			.class("h-full w-full")
			.onMount(WatchTile({ isBar: panelType === "bar" }))
			.children(
				widgetTile(
					h,
					{
						h,
						state: dataStateOf(props.state),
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
						variables: variableValuesOf(props.variables),
						retry: ShareTileMessage.ClickedRetry(),
						onChart: (message): Msg => ShareTileMessage.GotChartMessage({ message }),
						onSort: (field, isText): Msg => ShareTileMessage.ClickedSortColumn({ field, isText }),
					},
					widget,
				),
			)
	},
})
