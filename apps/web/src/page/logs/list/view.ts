import { resolveRefreshIntervalSeconds } from "../../../route/dashboard-controls"
import { Option } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { isSameFailure } from "@maple/views/data/load-failure"
import * as LogsExplorer from "@maple/views/logs/explorer"
import type { PageViewInputs } from "../../contract"
import { advancedFilterButton, appliedWhereClause } from "../../kit/advanced-filter"
import { dashboardPage } from "../../kit/dashboard-page"
import { advancedFilterDialog } from "./view-advanced"
import { searchPreset, timeControls } from "../../kit/time-controls"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import * as InfraCorrelation from "../../kit/infra-correlation"
import { logTraceHref } from "../log-links"
import { liveControls } from "../live-controls"
import { Message } from "./message"
import type { Model } from "./model"
import { DEFAULT_PRESET } from "./update"
import { viewsExplorer } from "./saved-views"
import { emptyState, isNeverReceived } from "./view-empty"
import { hstack, vstack } from "@maple/views/ui/stack"

const toExplorer = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

/** The sheet's Infrastructure tab: the hosts and pods its log's resource names. */
const detailInfraTab = (h: HtmlBuilder<Message>, model: Model, timeZone: string): Html =>
	h.submodel({
		slotId: "logs-detail-infra-panel",
		model: model.detailInfra,
		view: InfraCorrelation.view,
		viewInputs: {
			resourceAttributes: model.explorer.detail.log?.resourceAttributes ?? {},
			anchor: model.explorer.detail.log?.timestamp ?? "",
			spanDurationMs: 0,
			timeZone,
		},
		toParentMessage: (message) => Message.GotDetailInfraMessage({ message }),
	})

const toTimePicker = (message: TimeRangePicker.Message) => Message.GotTimePickerMessage({ message })

const headerActions = (h: HtmlBuilder<Message>, model: Model): Html => {
	// A custom range is a fixed window: nothing new to tail, so the cadence hides (the URL keeps it).
	const isCustomRange = searchPreset(model.search, DEFAULT_PRESET) === undefined
	const time = timeControls(h, {
		search: model.search,
		defaultPreset: DEFAULT_PRESET,
		window: model.window,
		onReset: Message.ClickedResetTimeRange(),
		onReload: Message.ClickedReload(),
		isReloading: model.isReloading,
		reloadControls: isCustomRange
			? undefined
			: liveControls(h, {
					refreshInterval: resolveRefreshIntervalSeconds(model.search.refresh, undefined),
					isInspecting: LogsExplorer.isInspectingOf(model.explorer),
					isScrolledAway: model.explorer.isScrolledAway,
					isReloading: model.isReloading,
					onReload: Message.ClickedReload(),
					onJumpToLatest: Message.ClickedJumpToLatest(),
					menu: model.refreshMenu,
					toMenuMessage: (message) => Message.GotRefreshMenuMessage({ message }),
				}),
		trigger: (label) =>
			h.submodel({
				slotId: "time-range-picker",
				model: model.timePicker,
				view: TimeRangePicker.view,
				toParentMessage: toTimePicker,
				viewInputs: {
					label,
					selectedPreset: searchPreset(model.search, DEFAULT_PRESET),
					presets: TimeRangePicker.PRESET_VALUES,
				},
			}),
	})
	return hstack(h, { gap: "2", wrap: true }, [
		SavedViews.control(h, {
			slotId: "logs-saved-views",
			model: model.savedViews,
			explorer: viewsExplorer([model.search]),
			toMessage: (message) => Message.GotSavedViewsMessage({ message }),
		}),
		advancedFilterButton(h, {
			isActive: (model.search.whereClause ?? "") !== "",
			onClick: Message.ClickedAdvancedFilter(),
		}),
		time,
	])
}

/** The list's error panel already explains a failure the volume strip shares. */
const isSharedFailure = (model: Model): boolean => {
	const list = AsyncData.getError(model.explorer.firstPage.data)
	const volume = AsyncData.getError(model.explorer.volume.data)
	return Option.isSome(list) && Option.isSome(volume) && isSameFailure(list.value, volume.value)
}

const content = (h: HtmlBuilder<Message>, model: Model, inputs: PageViewInputs): Html => {
	const query = LogsExplorer.logsQueryOf(model.search)
	const { timeZone } = inputs.context
	// A workspace that never sent logs gets its setup state without waiting on the stream; rows that
	// arrived anyway always show.
	const isWaitingForList = !AsyncData.hasData(model.explorer.firstPage.data)
	return (isNeverReceived(model) && isWaitingForList) || LogsExplorer.isEmpty(model.explorer, query)
		? emptyState(h, model, timeZone)
		: h.submodel({
				slotId: "logs-explorer-stream",
				model: model.explorer,
				view: LogsExplorer.streamView,
				viewInputs: { query, timeZone },
				toParentMessage: toExplorer,
			})
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const query = LogsExplorer.logsQueryOf(model.search)
	const { timeZone, pinnedNamespace } = inputs.context
	return h.div(
		[h.Class("contents")],
		[
			dashboardPage(
				h,
				{
					title: "Logs",
					description: "Every log line your services send, newest first.",
					filters: h.submodel({
						slotId: "logs-explorer-rail",
						model: model.explorer,
						view: LogsExplorer.railView,
						viewInputs: { query, pinnedNamespace },
						toParentMessage: toExplorer,
					}),
					actions: headerActions(h, model),
					sticky: isSharedFailure(model)
						? undefined
						: h.submodel({
								slotId: "logs-explorer-volume",
								model: model.explorer,
								view: LogsExplorer.volumeView,
								viewInputs: { timeZone, canSelectRange: true },
								toParentMessage: toExplorer,
							}),
					fill: true,
					isScrolled: model.explorer.isScrolledAway,
				},
				[
					vstack(h, { grow: true, className: "min-h-0 p-4" }, [
						...(model.search.whereClause === undefined || model.search.whereClause === ""
							? []
							: [
									appliedWhereClause(h, {
										whereClause: model.search.whereClause,
										onClear: Message.ClickedClearWhereClause(),
									}),
								]),
						h.submodel({
							slotId: "logs-explorer-chips",
							model: model.explorer,
							view: LogsExplorer.chipsView,
							viewInputs: { query, pinnedNamespace },
							toParentMessage: toExplorer,
						}),
						content(h, model, inputs),
					]),
				],
			),
			h.submodel({
				slotId: "logs-explorer-sheet",
				model: model.explorer,
				view: LogsExplorer.sheetView,
				viewInputs: {
					timeZone,
					canFilter: true,
					traceHref: logTraceHref,
					infraTab: () => detailInfraTab(h, model, timeZone),
				},
				toParentMessage: toExplorer,
			}),
			advancedFilterDialog(h, model),
		],
	)
})
