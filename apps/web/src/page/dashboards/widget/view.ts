import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { WIDGET_CHART_TOKENS } from "../kit/chart-tokens"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { button } from "@maple/views/ui/button"
import { chartSkeleton } from "@maple/views/ui/chart-skeleton"

import { inlineCode } from "@maple/views/ui/inline-code"
import { skeleton } from "@maple/views/ui/skeleton"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { detailTitle, detailTitleSkeleton } from "../../kit/detail-header"
import { resourceNotFound } from "../../kit/resource-not-found"
import { presetLabel } from "@maple/ui/lib/time-preset"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { dataStateOf } from "../kit/data-state"
import { widgetTile } from "../kit/tiles"
import { MeasurePreview } from "./command"
import { Message } from "./message"
import type { Model } from "./model"
import { applyPermission, canApply, previewWidgetOf } from "./update"
import type { Widget } from "../../../native/pages/dashboards/widget/lowering"
import { leaveDialog } from "./view-dialog"
import { queryEditor } from "./view-query"
import { settingsRail } from "./view-rail"
import { hstack, vstack } from "@maple/views/ui/stack"
import { Array as Arr, String as Str } from "effect"
import { gatedControl } from "../../kit/session-grants"

type H = HtmlBuilder<Message>

const editorSkeleton = (h: H): Html =>
	h.div(
		[h.Role("status"), h.AriaLabel("Loading widget")],
		[
			h.span([h.Class("sr-only")], ["Loading widget"]),
			vstack(h, { gap: "6", attributes: [h.AriaHidden(true)] }, [
				h.div(
					[
						h.Class(
							"h-64 w-full overflow-hidden rounded-md ring-1 ring-border bg-card p-2 animate-tile-in motion-reduce:animate-none",
						),
						h.Style({ "animation-delay": "0ms" }),
					],
					[chartSkeleton(h, "line")],
				),
				vstack(
					h,
					{ gap: "4", className: "max-w-md" },
					Arr.map([1, 2, 3, 4], (index) =>
						vstack(
							h,
							{
								gap: "1.5",
								className: "animate-tile-in motion-reduce:animate-none",
								attributes: [h.Style({ "animation-delay": `${index * 40}ms` })],
							},
							[skeleton(h, "h-3 w-20"), skeleton(h, "h-9 w-full")],
						),
					),
				),
			]),
		],
	)

/** No such widget on this board. */
const notFound = (h: H, widgetId: string, dashboardHref: string): Html =>
	resourceNotFound(h, {
		title: "Widget not found",
		description: [
			"No widget with id ",
			inlineCode(h, { className: "break-all px-1.5 py-0.5" }, [widgetId]),
		],
		back: { href: dashboardHref, label: "Back to dashboard" },
		className: "py-24",
	})

const timeLabel = (model: Model): string =>
	model.timeRange === null
		? ""
		: model.timeRange.type === "relative"
			? presetLabel(model.timeRange.value)
			: `${model.timeRange.startTime} - ${model.timeRange.endTime}`

/** The previewed stat's sparkline series, read like any tile's data (its own data source). */
const sparklineState = (model: Model, widget: Widget) => {
	const source = widget.display.sparkline?.dataSource
	return model.sparkGate === null || source === undefined
		? null
		: dataStateOf(model.requests, { ...widget, dataSource: source }, model.sparkGate)
}

/** The preview hero: the editor's range picker over the widget as it would render. */
const preview = (h: H, model: Model, timeZone: string): Html => {
	const widget = previewWidgetOf(model)
	return h.div(
		[h.Class("border-b bg-surface-sunken p-6")],
		[
			hstack(h, { align: "stretch", justify: "end", className: "mb-3" }, [
				h.submodel({
					slotId: "widget-editor-time-picker",
					model: model.timePicker,
					view: TimeRangePicker.view,
					viewInputs: {
						label: timeLabel(model),
						selectedPreset:
							model.timeRange?.type === "relative" ? model.timeRange.value : undefined,
						presets: TimeRangePicker.PRESET_VALUES,
						timeZone,
						hasHotkey: false,
					},
					toParentMessage: (message) => Message.GotTimePickerMessage({ message }),
				}),
			]),
			h.div(
				[h.Class("h-[420px]"), h.OnMount(MeasurePreview())],
				widget === null
					? []
					: [
							widgetTile(
								h,
								{
									h,
									state: dataStateOf(model.requests, widget, model.gate),
									isEdit: false,
									menu: null,
									isMenuOpen: false,
									hasGrip: false,
									configure: null,
									chart: model.chart,
									themeColors: model.themeColors,
									chartRuntime: model.chartRuntime,
									nowMs: model.nowMs,
									timeZone,
									tableSort: model.tableSort,
									onChart: (message) => Message.GotChartMessage({ message }),
									onSort: (field, isText) => Message.ClickedSortColumn({ field, isText }),
									sparkline: sparklineState(model, widget),
									sparklineChart: model.sparklineChart,
									onSparklineChart: (message) =>
										Message.GotSparklineChartMessage({ message }),
								},
								widget,
							),
						],
			),
		],
	)
}

const editor = (h: H, model: Model, timeZone: string): Html =>
	h.div(
		// Below `md` the rail stacks under the editor and the page scrolls; from `md` each pane scrolls.
		[
			h.Class(
				"animate-in fade-in slide-in-from-bottom-2 duration-200 flex flex-col md:flex-row md:flex-1 md:min-h-0 -m-4",
			),
		],
		[
			h.div(
				[h.Class("min-w-0 md:flex-1 md:overflow-y-auto")],
				[preview(h, model, timeZone), queryEditor(h, model, timeZone)],
			),
			h.aside(
				[
					h.Class(
						"w-full md:w-[272px] shrink-0 border-t md:border-t-0 md:border-l md:overflow-y-auto p-5 bg-surface-faint",
					),
				],
				[settingsRail(h, model, timeZone)],
			),
		],
	)

/** The widget's name as the page title, the dashboard it sits on in the label above. */
const titleOf = (h: H, model: Model): Html | undefined => {
	if (model.status === "Missing") return undefined
	if (model.state === null || model.document === null) return detailTitleSkeleton(h, false)
	const name = Str.trim(model.state.title)
	return detailTitle(h, {
		kind: ["Widget", model.document.name],
		title: [name === "" ? "Untitled widget" : name],
		placeholder: name === "",
	})
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: WIDGET_CHART_TOKENS }))],
		[
			dashboardPage(h, { width: "full", titleContent: titleOf(h, model) }, [
				model.status === "Ready" && model.state !== null
					? editor(h, model, inputs.context.timeZone)
					: model.status === "Missing"
						? notFound(h, model.widgetId, `/dashboards/${model.dashboardId}`)
						: editorSkeleton(h),
			]),
			leaveDialog(h, model),
		],
	),
)

/** Cancel and Apply, once the widget is open. */
export const topbarActions = Submodel.defineView<Model, Message, PageViewInputs>((model, _inputs, h) =>
	model.status !== "Ready" || model.state === null
		? null
		: hstack(h, { gap: "2" }, [
				button(
					h,
					{
						variant: "outline",
						size: "sm",
						isDisabled: model.isSaving,
						attributes: [h.OnClick(Message.ClickedCancel())],
					},
					["Cancel"],
				),
				gatedControl(h, model, applyPermission(model), (isLocked) =>
					button(
						h,
						{
							size: "sm",
							isLoading: model.isSaving,
							isDisabled: !canApply(model) || isLocked,
							attributes: [h.OnClick(Message.ClickedApply())],
						},
						["Apply"],
					),
				),
			]),
)
