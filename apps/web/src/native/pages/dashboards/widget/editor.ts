// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open editor: the preview and the query editor, beside the settings rail. */
import type * as Policy from "@maple/domain/policy"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { AsyncResult } from "effect/reactivity"
import type { WidgetGate } from "../../../../page/dashboards/kit/widget-data"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import type { Widget } from "../../../../page/dashboards/widget/lowering"
import type { Suggestion } from "../../../../page/dashboards/widget/suggestions"
import type { MetricKeys } from "../../../../page/kit/query-builder/metrics-body"
import type { WarehouseExecutor } from "@maple/web-data/warehouse/warehouse-services"
import type { ReadWidgetPreview } from "../../../queries/dashboard-widget"
import type { AutocompleteSlots } from "../../../queries/rule-editor"
import type { ReadWhereKeyValues } from "../../../queries/where-values"
import { previewGatesOf, previewWidgetOf } from "./data"
import {
	boardOf,
	grantsOf,
	type Queries,
	widgetOf,
	type WidgetEditorDef,
	type WidgetEditorModel,
	type WidgetEditorProps,
} from "./def"
import { previewHero } from "./view-preview"
import { queryEditor } from "./view-query"
import { settingsRail } from "./view-rail"

type Impl = Parameters<typeof WidgetEditorDef.make>[0]
export type EditorH = Parameters<Impl["view"]>[0]

/** What the editor's children read: the preview's request and the where editor's key values. */
export type EditorR = ReadWidgetPreview | ReadWhereKeyValues | WarehouseExecutor

/** What the editor's views read: the Model, the editing state and the reads, gathered once per render. */
export type EditorView = Readonly<{
	model: WidgetEditorModel
	props: WidgetEditorProps
	state: EditorState
	grants: ReadonlyArray<Policy.Permission>
	timeZone: string
	/** The stored widget, and the widget the preview draws. */
	widget: Widget
	preview: Widget | null
	gate: WidgetGate | null
	sparkGate: WidgetGate | null
	themeColors: ThemeColors | null
	chartRuntime: ChartRuntime
	slots: AutocompleteSlots | null
	metricOptions: ReadonlyArray<Readonly<{ value: string; label: string; isMonotonic: boolean }>>
	metricKeys: Readonly<Record<string, MetricKeys>>
	/** The funnel and paths panels' suggestions, by lookup. */
	suggestions: Readonly<Record<string, ReadonlyArray<Suggestion>>>
	/** The services the metric list read, for a metrics query's where editor. */
	metricServices: ReadonlyArray<string>
}>

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const chartRuntimeOf = (queries: Queries): ChartRuntime =>
	AsyncResult.isSuccess(queries.chartRuntime)
		? { _tag: "Ready" }
		: AsyncResult.isFailure(queries.chartRuntime)
			? { _tag: "Failed", reason: "The chart library could not load" }
			: { _tag: "Loading" }

export const viewOf = (
	props: WidgetEditorProps,
	model: WidgetEditorModel,
	queries: Queries,
): EditorView | null => {
	const widget = widgetOf(props, queries)
	const state = model.state
	if (widget === null || state === null || boardOf(queries) === null) return null
	const preview = previewWidgetOf(model, widget)
	const gates = previewGatesOf(props, model, preview, valueOf(queries.variableOptions))
	return {
		model,
		props,
		state,
		grants: grantsOf(props, queries),
		timeZone: props.context.timeZone,
		widget,
		preview,
		gate: gates.gate,
		sparkGate: gates.sparkGate,
		themeColors: valueOf(queries.themeColors),
		chartRuntime: chartRuntimeOf(queries),
		slots: valueOf(queries.autocomplete),
		metricOptions: valueOf(queries.metricOptions)?.options ?? [],
		metricKeys: valueOf(queries.metricKeys) ?? {},
		suggestions: valueOf(queries.suggestions) ?? {},
		metricServices: valueOf(queries.metricOptions)?.services ?? [],
	}
}

export const editorView = (h: EditorH, v: EditorView) =>
	// Below `md` the rail stacks under the editor and the page scrolls; from `md` each pane scrolls.
	h.div
		.class(
			"animate-in fade-in slide-in-from-bottom-2 duration-200 flex flex-col md:flex-row md:flex-1 md:min-h-0 -m-4",
		)
		.children(
			h.div
				.class("min-w-0 md:flex-1 md:overflow-y-auto")
				.children(previewHero(h, v), queryEditor(h, v)),
			h.aside
				.class(
					"w-full md:w-[272px] shrink-0 border-t md:border-t-0 md:border-l md:overflow-y-auto p-5 bg-surface-faint",
				)
				.children(settingsRail(h, v)),
		)
