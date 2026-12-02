// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One widget of a template's preview: it reads its own planned request and keeps its chart's
 * interaction state and its table sort, so the gallery holds neither.
 */
import { DashboardWidgetSchema } from "@maple/domain/http"
import { V2DashboardVariable } from "@maple/domain/http/v2"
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
import { WidgetGate } from "../../../../page/dashboards/kit/widget-data"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { widgetTile } from "../kit/tiles"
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

type Impl = Parameters<typeof PreviewTileDef.make>[0]
type Queries = Parameters<Impl["view"]>[0]["queries"]

const DEFECT = { title: null, message: "The widget's data could not be read", kind: "runtime" } as const

/** The tile's answer as the request slot the shared `dataStateOf` reads. */
const slotsOf = (gate: PreviewTileProps["gate"], data: Queries["data"]): RequestSlots => {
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

/** A column header click: a new column sorts by its natural direction, the same one flips then clears. */
const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

export const PreviewTile = PreviewTileDef.make({
	init: ($) => $.set({ chart: Chart.init(), tableSort: { key: null, dir: "desc" } }),
	update: {
		GotChartMessage: ($, { message }) => {
			const next = Chart.update($.model.chart, message)
			return $.evolve({ chart: next.model })
		},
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
