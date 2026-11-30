import { TONE_COLOR } from "@maple/ui/lib/tone"
import { AsyncData as FoldkitAsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { activeFilterChips } from "@maple/views/ui/filters/active-filter-chips"
import { emptyOnFailure } from "../../../data/enrichment"
import { healthGapNotice, healthGapOf } from "../../kit/health-gap-notice"
import { errorState } from "@maple/views/ui/error-state"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { timeControls } from "../../kit/time-controls"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { DEFAULT_PRESET, summaryOf } from "./update"
import { Message } from "./message"
import type { Model, ServiceRow } from "./model"
import { commitSummariesOf, displayedServices, releaseLabeler, singleRowServices } from "./derive"
import { filtersRail } from "./view-filters"
import { loadingState, servicesTable, THROUGHPUT_COLOR } from "./view-table"
import { Array as Arr } from "effect"

/** The colour tokens the sparklines read off the theme. */
const THEME_TOKENS = [TONE_COLOR.crit, THROUGHPUT_COLOR]

const FACETS = [
	{ label: "Environment", include: "environments", exclude: "excludedEnvironments" },
	{ label: "Namespace", include: "namespaces", exclude: "excludedNamespaces" },
	{ label: "Release", include: "commitShas", exclude: "excludedCommitShas" },
] as const

type ChipParam = (typeof FACETS)[number]["include" | "exclude"]

/** Exclusions first; URL namespace chips hide while the org pin is on. */
const filterChips = (model: Model, pinnedNamespace: string | null) => {
	const releaseLabel = releaseLabeler(commitSummariesOf(model))
	const chipOf = (param: ChipParam, label: string, isNegated: boolean) => {
		const values = model.search[param]
		return values === undefined || values.length === 0
			? []
			: [
					{
						id: param,
						label,
						values,
						isNegated,
						onRemove: Message.RemovedFilterChip({ param }),
						valueLabel: (value: string) =>
							param === "commitShas" || param === "excludedCommitShas"
								? releaseLabel(value)
								: value,
					},
				]
	}
	return Arr.filter(
		[
			...Arr.flatMap(FACETS, (facet) => chipOf(facet.exclude, facet.label, true)),
			...Arr.flatMap(FACETS, (facet) => chipOf(facet.include, facet.label, false)),
		],
		(chip) => pinnedNamespace === null || (chip.id !== "namespaces" && chip.id !== "excludedNamespaces"),
	)
}

/** Above a loaded table whose health was computed without its alerts or anomalies. */
const healthGap = (h: HtmlBuilder<Message>, model: Model): ReadonlyArray<Html> => {
	const gap = healthGapOf(model.incidents, model.anomalies.data)
	return gap === null || !FoldkitAsyncData.hasData(model.overview.data)
		? []
		: [healthGapNotice(h, gap, "mb-4")]
}

const tableArea = (h: HtmlBuilder<Message>, model: Model, inputs: PageViewInputs): Html => {
	const blocking = FoldkitAsyncData.all([
		model.overview.data,
		model.sparklines.data,
		emptyOnFailure(model.anomalies.data),
		emptyOnFailure(model.incidents),
	])
	return FoldkitAsyncData.matchData(blocking, {
		onEmpty: () => loadingState(h),
		onFailure: (failure) =>
			errorState(h, { failure, title: "Couldn't load services", onRetry: Message.ClickedReload() }),
		// The table paints once its sparklines can: they need the chart runtime and theme colours.
		onData: ([overview]) =>
			!isPaintReady(model, overview)
				? loadingState(h)
				: servicesTable(
						h,
						{
							model,
							summary: summaryOf(model),
							theme: model.themeColors,
							isNamespacePinned: inputs.context.pinnedNamespace !== null,
							timeZone: inputs.context.timeZone,
							singleRowServices: singleRowServices(overview),
						},
						overview,
						FoldkitAsyncData.isRefreshing(blocking),
					),
	})
}

const isPaintReady = (model: Model, overview: ReadonlyArray<ServiceRow>): boolean => {
	const services = displayedServices(overview, summaryOf(model), model.search)
	return services.length === 0 || (model.themeColors !== null && model.chartRuntime._tag !== "Loading")
}

const toTimePicker = (message: TimeRangePicker.Message) => Message.GotTimePickerMessage({ message })

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: THEME_TOKENS }))],
		[
			dashboardPage(
				h,
				{
					title: "Services",
					description: "Request rate, error rate and latency for every service sending traces.",
					filters: filtersRail(h, model, summaryOf(model), inputs.context.pinnedNamespace),
					actions: timeControls(h, {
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
									presets: TimeRangePicker.LONG_RANGE_PRESET_VALUES,
								},
							}),
					}),
				},
				[
					activeFilterChips(h, { chips: filterChips(model, inputs.context.pinnedNamespace) }),
					...healthGap(h, model),
					tableArea(h, model, inputs),
				],
			),
		],
	),
)
