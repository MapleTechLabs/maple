/**
 * One widget of a template's preview: it reads its own planned request and keeps its chart's
 * interaction state and its table sort, so the gallery holds neither.
 */
import { DashboardWidgetSchema } from "@maple/domain/http"
import { V2DashboardVariable } from "@maple/domain/http/v2"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { Schema } from "effect"
import { dataStateOf } from "../model/kit/data-state"
import { WidgetGate } from "../model/kit/widget-data"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { nextSort, slotsOf, TableSort, widgetTile } from "../kit/tiles"
import { previewVariableValues } from "./data"

export const PreviewTileProps = Schema.Struct({
	widget: DashboardWidgetSchema,
	/** What the tile asked for over the preview's window; `null` until the clock is read. */
	gate: Schema.NullOr(WidgetGate),
	nowMs: Schema.NullOr(Schema.Number),
	timeZone: Schema.String,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	/** The preview's variables: titles and queries read each at its default. */
	variables: Schema.Array(V2DashboardVariable),
})
export type PreviewTileProps = typeof PreviewTileProps.Type

export const PreviewTileModel = Schema.Struct({ chart: Chart.Model, tableSort: TableSort })

export const PreviewTileMessage = UiSchema.TaggedEnum({
	GotChartMessage: { message: Chart.Message },
	ClickedSortColumn: { field: Schema.String, isText: Schema.Boolean },
})
type Msg = typeof PreviewTileMessage.Type

const PreviewTileDef = Html.component({
	name: "TemplatePreviewTile",
	props: PreviewTileProps,
	model: PreviewTileModel,
	message: PreviewTileMessage,
	queries: {
		data: {
			query: ReadTemplateTile,
			args: ({ props }: { readonly props: PreviewTileProps }) =>
				props.gate?._tag === "Request" ? props.gate.request : undefined,
		},
	},
})

export const PreviewTile = PreviewTileDef.make({
	init: ($) => $.set({ chart: Chart.init(), tableSort: { key: null, dir: "desc" } }),
	update: {
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		ClickedSortColumn: ($, { field, isText }) =>
			$.evolve({ tableSort: nextSort($.model.tableSort, field, isText) }),
	},
	view: (h, model) => {
		const props = h.props
		return widgetTile(
			h,
			{
				h,
				state: dataStateOf(slotsOf(props.gate, h.queries.data), props.widget, props.gate),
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
				variables: previewVariableValues(props.variables),
				onChart: (message): Msg => PreviewTileMessage.GotChartMessage({ message }),
				onSort: (field, isText): Msg => PreviewTileMessage.ClickedSortColumn({ field, isText }),
			},
			props.widget,
		)
	},
})
