import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Option, Array as Arr } from "effect"
import { isChartRuntimeReady } from "@maple/views/charts/chart-runtime"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import {
	FAILURE_KEY_SEPARATOR,
	failureKey,
	isSameFailure,
	type LoadFailure,
} from "@maple/views/data/load-failure"
import { errorState } from "@maple/views/ui/error-state"
import * as Select from "@maple/views/ui/select"
import type { PageViewInputs } from "../contract"
import { dashboardPage } from "../kit/dashboard-page"
import { environmentSwitcher } from "../kit/environment-switcher"
import { signalEmptyState } from "../kit/signal-empty-state"
import { presenceOf } from "@maple/views/data/signal-presence"
import { timeControls } from "../kit/time-controls"
import * as TimeRangePicker from "../kit/time-range-picker"
import {
	defaultPreset,
	environmentFilter,
	environmentItems,
	selectedEnvironment,
	timePresetOf,
} from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { healthList, healthOverview, type SliceSearch } from "./view-health"
import { metricsGrid, THEME_TOKENS } from "./view-metrics"
import { usageCards } from "./view-usage"

import { Message as SetupMessage } from "./setup-checklist"
import * as SetupChecklistView from "./setup-checklist-view"
import { EMPTY as ANALYST_EMPTY } from "./analyst/update"
import * as AnalystView from "./analyst/view"
import { hstack } from "@maple/views/ui/stack"

const EMPTY_COLORS = {}

type H = HtmlBuilder<Message>

const toTimePicker = (message: TimeRangePicker.Message) => Message.GotTimePickerMessage({ message })
const toSelect = (message: Select.Message) => Message.GotEnvironmentSelectMessage({ message })

/** The header: the environment select, then the time range controls, in one row. */
const headerActions = (h: H, model: Model): Html => {
	const preset = defaultPreset(model)
	const controls = timeControls(h, {
		search: model.search,
		defaultPreset: preset,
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
						(model.search.startTime === undefined ? preset : undefined),
					presets: TimeRangePicker.PRESET_VALUES,
				},
			}),
	})
	return environmentSwitcher(h, {
		select: model.environmentSelect,
		value: selectedEnvironment(model),
		entries: environmentItems(model),
		toMessage: toSelect,
		toView: (parts) => hstack(h, { gap: "2" }, [...parts, controls]),
	})
}

/** The health list's empty state; skeleton until the page-init presence read settles. */
const servicesEmptyState = (h: H, model: Model, timeZone: string): Html =>
	signalEmptyState(h, {
		signal: "traces",
		noun: "services",
		guideDocs: "services",
		presence: presenceOf(model.presence, "traces"),
		nowMs: model.nowMs ?? 0,
		timeZone,
		className: "py-8",
	})

type PageFailure = Readonly<{ failure: LoadFailure; title: string; onRetry: Message }>

/** The page-level reads that failed; one strip when both failed the same way. */
const pageFailures = (model: Model): ReadonlyArray<PageFailure> => {
	const facets = Option.getOrUndefined(AsyncData.getError(model.facets.data))
	const setup = model.setup === null ? undefined : SetupChecklistView.setupFailure(model.setup)
	// The strip stands for every quiet card under it, so its Try again retries all failed reads.
	const stripRetry = Message.ClickedRetryPage()
	if (facets !== undefined && setup !== undefined && isSameFailure(facets, setup))
		return [{ failure: facets, title: "Couldn't load the overview", onRetry: stripRetry }]
	return [
		...(facets === undefined
			? []
			: [{ failure: facets, title: "Couldn't load environments", onRetry: stripRetry }]),
		...(setup === undefined
			? []
			: [
					{
						failure: setup,
						title: "Couldn't check whether your app is sending data",
						onRetry: Message.GotSetupMessage({ message: SetupMessage.TickedPoll() }),
					},
				]),
	]
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	// The role can arrive after `init`: until the page's Mount starts its reads, it draws its skeletons.
	if (inputs.context.audience === "analyst")
		return h.submodel({
			slotId: "analyst-home",
			model: model.analyst ?? ANALYST_EMPTY,
			view: AnalystView.view,
			viewInputs: inputs,
			toParentMessage: (message) => Message.GotAnalystMessage({ message }),
		})
	const slice: SliceSearch = {
		startTime: model.window?.startTime,
		endTime: model.window?.endTime,
		timePreset: timePresetOf(model),
		environments: environmentFilter(model),
	}
	const nowMs = model.nowMs ?? 0
	const environments = environmentFilter(model)
	const failures = pageFailures(model)
	const pageFailureKeys = Arr.join(
		Arr.map(failures, ({ failure }) => failureKey(failure)),
		FAILURE_KEY_SEPARATOR,
	)
	const isExplained = (failure: LoadFailure) =>
		Arr.some(failures, (page) => isSameFailure(page.failure, failure))
	return h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: THEME_TOKENS }))],
		[
			dashboardPage(
				h,
				{
					title: "Overview",
					description: "How your services are doing right now, and what changed in this window.",
					actions: headerActions(h, model),
				},
				[
					...(model.setup === null
						? []
						: [
								h.submodel({
									slotId: "setup-checklist",
									model: model.setup,
									view: SetupChecklistView.view,
									toParentMessage: (message) => Message.GotSetupMessage({ message }),
								}),
							]),
					...Arr.map(failures, ({ failure, title, onRetry }) =>
						errorState(h, { failure, title, variant: "row", onRetry, className: "mb-4" }),
					),
					healthOverview(h, { model, slice, nowMs }),
					usageCards(h, model, isExplained),
					metricsGrid(h, model, {
						colors: model.themeColors ?? EMPTY_COLORS,
						isChartReady: model.themeColors !== null && isChartRuntimeReady(model.chartRuntime),
						timeZone: inputs.context.timeZone,
						nowMs,
						useRefinement: environments === undefined,
						pageFailureKeys,
					}),
					healthList(h, {
						model,
						slice,
						nowMs,
						emptyState: servicesEmptyState(h, model, inputs.context.timeZone),
						isNeverReceived: presenceOf(model.presence, "traces").status === "absent",
					}),
				],
			),
		],
	)
})
