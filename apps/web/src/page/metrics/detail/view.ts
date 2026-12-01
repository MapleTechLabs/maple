import { AsyncData, Submodel } from "foldkit"
import * as AddToDashboard from "./add-to-dashboard"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { chartLoading } from "@maple/views/ui/chart-state"
import { emptyMessage } from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { skeleton } from "@maple/views/ui/skeleton"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { detailTitle } from "../../kit/detail-header"
import { docsLink } from "../../kit/signal-empty-state"
import { timeControls } from "../../kit/time-controls"
import * as SavedViews from "../../kit/saved-views"
import { metricViewsExplorer } from "../../../native/pages/metrics/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import type { CatalogSummary } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { metricTypeLabel } from "@maple/views/ui/metric-type"
import { DEFAULT_PRESET, draftOf, summaryOf } from "./update"
import { graduationActions, queryControls } from "./view-controls"
import { metadataPanel, metricBreakdown, metricChart } from "./view-panels"
import { exemplarsPanel } from "./view-exemplars"
import { isHistogramType } from "./exemplars"
import { HEATMAP_TOKENS } from "@maple/views/charts/heatmap-chart"
import { chartUnitFromOtel } from "@maple/views/lib/otel-units"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"

type H = HtmlBuilder<Message>

const toTimePicker = (message: TimeRangePicker.Message) => Message.GotTimePickerMessage({ message })

const savedViews = (h: H, model: Model): Html =>
	SavedViews.control(h, {
		slotId: "metric-saved-views",
		model: model.savedViews,
		explorer: metricViewsExplorer([model.metricName, model.search]),
		toMessage: (message) => Message.GotSavedViewsMessage({ message }),
	})

const timeActions = (h: H, model: Model): Html =>
	timeControls(h, {
		search: model.search,
		defaultPreset: DEFAULT_PRESET,
		window: model.window,
		onReset: Message.ClickedResetTimeRange(),
		onReload: Message.ClickedReload(),
		isReloading: model.isReloading,
		trigger: (label) =>
			h.submodel({
				slotId: "time-range-picker",
				model: model.timePicker,
				view: TimeRangePicker.view,
				toParentMessage: toTimePicker,
				viewInputs: {
					label,
					selectedPreset:
						model.search.timePreset ??
						(model.search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: TimeRangePicker.PRESET_VALUES,
				},
			}),
	})

const loading = (h: H): Html =>
	h.div(
		[h.Class("space-y-4")],
		[skeleton(h, "h-14 w-full"), chartLoading(h, { variant: "area", height: 320 })],
	)

const noData = (h: H, metricName: string): Html =>
	emptyMessage(h, { dashed: true, className: "flex flex-col items-center p-12" }, [
		typography(h, { tone: "foreground", weight: "medium", as: "p" }, [
			"No data for this metric in this window",
		]),
		h.p(
			[h.Class("mt-2 max-w-md")],
			[
				typography(h, { mono: true }, [metricName]),
				" has no datapoints in this window. Widen the time range, or check that the service emitting it is still running.",
			],
		),
		h.span([h.Class("mt-3")], [docsLink(h, "metrics")]),
	])

const content = (h: H, model: Model, summary: CatalogSummary, timeZone: string): Html => {
	const draft = draftOf(model, summary)
	return vstack(h, { gap: "4" }, [
		graduationActions(h, model),
		h.submodel({
			slotId: "metric-add-to-dashboard-dialog",
			model: model.addToDashboard,
			view: AddToDashboard.view,
			viewInputs: { metricName: model.metricName },
			toParentMessage: (message) => Message.GotAddToDashboardMessage({ message }),
		}),
		queryControls(h, model, summary.metricType, summary.isMonotonic),
		h.div(
			[h.Class("grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]")],
			[
				vstack(h, { gap: "4", shrink: true }, [
					metricChart(h, model, draft, summary.unit, timeZone),
					exemplarsPanel(
						h,
						model,
						chartUnitFromOtel(summary.unit, summary.metricName),
						timeZone,
						isHistogramType(summary.metricType) && model.search.display === "distribution",
					),
					metricBreakdown(h, model, draft),
				]),
				metadataPanel(h, model, summary, timeZone),
			],
		),
	])
}

const body = (h: H, model: Model, timeZone: string): Html =>
	AsyncData.matchData(model.catalog.data, {
		onEmpty: () => loading(h),
		onFailure: (failure) =>
			errorState(h, { failure, title: "Couldn't load metric", onRetry: Message.ClickedReload() }),
		onData: () => {
			const summary = summaryOf(model)
			return summary === null ? noData(h, model.metricName) : content(h, model, summary, timeZone)
		},
	})

/** The eyebrow's type, as the type badge names it; none until the catalog answers. */
const typeLabelOf = (model: Model): string | null => {
	const summary = summaryOf(model)
	return summary === null ? null : metricTypeLabel(summary.metricType)
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.div(
		[
			h.Class("contents"),
			h.OnMount(ResolveThemeColors({ tokens: [...AREA_CHART_TOKENS, ...HEATMAP_TOKENS] })),
		],
		[
			dashboardPage(
				h,
				{
					width: "full",
					// A metric name is an identifier, so it is set in mono like elsewhere.
					titleContent: detailTitle(h, {
						kind: ["Metric", typeLabelOf(model)],
						title: [typography(h, { mono: true }, [model.metricName])],
						titleText: model.metricName,
					}),
					actions: hstack(h, { gap: "2", wrap: true }, [
						savedViews(h, model),
						timeActions(h, model),
					]),
				},
				[body(h, model, inputs.context.timeZone)],
			),
		],
	),
)
