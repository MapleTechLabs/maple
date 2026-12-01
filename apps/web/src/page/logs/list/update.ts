import { pickerStep } from "../../kit/page-time"
import { WIDEN_TIME_PRESET } from "../../kit/time-controls"
import type { RequestMode } from "@maple/views/data/keyed"
import { Option } from "effect"
import { AsyncData, Command } from "foldkit"
import * as LogsExplorer from "@maple/views/logs/explorer"
import * as Menu from "@maple/views/ui/menu"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import { AppRoute, hrefOf } from "../../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import * as InfraCorrelation from "../../kit/infra-correlation"
import { LOG_PAGE_PATH } from "../log-links"
import { copyToast } from "../../kit/clipboard"
import { contextWindowStep, routeWindowStep, snapModeOf } from "../../kit/route-window"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { CompleteReloadSpin, LoadSignalPresence, ResolveWindow } from "./command"
import { explorerInput, type Search } from "./derive"
import { advancedHandlers, initAdvanced } from "./advanced"
import { navigate } from "./navigation"
import { viewsExplorer } from "./saved-views"
import { Message } from "./message"
import type { Model } from "./model"

export type Return = PageReturn<Model, Message>

export const DEFAULT_PRESET = "12h"

export const resolveCommand = (model: Model, context: PageContext, mode: RequestMode) =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

const searchHref = (search: Search) => hrefOf(AppRoute.Logs({ search }))

const toSavedViews = (message: SavedViews.Message) => Message.GotSavedViewsMessage({ message })
const toExplorer = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

/** The sheet's Infrastructure tab, fresh for each log it shows. */
const detailInfraFor = (context: PageContext) => InfraCorrelation.init("logs-detail-infra", context.orgId)

/** The explorer's step, its asks answered: a query into the URL, a copy into a toast. */
export const liftExplorer = (model: Model, step: LogsExplorer.Return, context: PageContext): Return => {
	const next = { ...model, explorer: step.model }
	const commands = Command.mapMessages(step.commands ?? [], toExplorer)
	const out = step.outMessage
	if (out === undefined) return { model: next, commands }
	const answered = LogsExplorer.OutMessage.match<Return>(out, {
		ChangedQuery: ({ query, isReplace }) => navigate(next, { ...model.search, ...query }, isReplace),
		// Absolute bounds, written as a replace.
		ChoseTimeRange: (range) => navigate(next, { ...model.search, ...range, timePreset: undefined }, true),
		Copied: ({ label, isOk }) => ({ model: next, outMessage: copyToast(label, isOk) }),
		ClickedClearNamespacePin: () => ({
			model: next,
			outMessage: PageOutMessage.RequestedNamespacePin({ maybeNamespace: Option.none() }),
		}),
		OpenedLog: () => ({ model: { ...next, detailInfra: detailInfraFor(context) } }),
	})
	return { ...answered, commands: [...commands, ...(answered.commands ?? [])] }
}

/** The explorer re-reads under the page's current window, query and pin. */
const loadExplorer = (model: Model, context: PageContext, mode: RequestMode): Return =>
	liftExplorer(model, LogsExplorer.load(model.explorer, explorerInput(model, context), mode), context)

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const searchText = route.search.search
	const explorer = LogsExplorer.init({
		id: "logs",
		logPagePath: LOG_PAGE_PATH,
		...(searchText !== undefined && { searchText }),
	})
	const model: Model = {
		search: route.search,
		window: null,
		windowZone: null,
		nowMs: 0,
		explorer: explorer.model,
		presence: SignalPresenceData.Loading(),
		timePicker: TimeRangePicker.init("logs-time-range"),
		refreshMenu: Menu.init("logs-refresh-menu"),
		savedViews: SavedViews.init("logs-views"),
		detailInfra: InfraCorrelation.init("logs-detail-infra", ""),
		refreshVersion: 0,
		isReloading: false,
		advanced: initAdvanced(),
	}
	return {
		model,
		commands: [
			LoadSignalPresence({ orgId: context.orgId }),
			resolveCommand(model, context, "Load"),
			...Command.mapMessages(explorer.commands, toExplorer),
			SavedViews.loadCommand(viewsExplorer([model.search]), toSavedViews),
		],
	}
}

/** The search changed (a filter, the window, a column): re-resolve and re-request. */
const routed = (model: Model, route: { readonly search: Search }, context: PageContext): Return => {
	if (searchHref(model.search) === searchHref(route.search)) return { model }
	const next = {
		...model,
		search: route.search,
		explorer: LogsExplorer.followSearch(
			model.explorer,
			LogsExplorer.logsQueryOf(model.search),
			LogsExplorer.logsQueryOf(route.search),
		),
	}
	// A moved window re-resolves, unsnapped after a Reload; any other change reads under the kept one.
	const resolve = (): Return => ({
		model: next,
		commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
	})
	return routeWindowStep(model.search, route.search, {
		resolve,
		requestAll: (mode) => (next.window === null ? resolve() : loadExplorer(next, context, mode)),
	})
}

/** A pin re-requests the same window; a new zone re-resolves it, as "today" moves. */
export const contextChanged = (model: Model, context: PageContext): Return =>
	contextWindowStep(model, context.timeZone, {
		idle: () => ({ model }),
		resolve: (mode) => ({ model, commands: [resolveCommand(model, context, mode)] }),
		requestAll: () => loadExplorer(model, context, "Load"),
	})

/** Reload, live tick or Jump to latest: a new `refreshVersion`, unsnapped, with the 600 ms spin. */
const reload = (model: Model, context: PageContext): Return => {
	const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
	return {
		model: reloaded,
		commands: [
			resolveCommand(reloaded, context, "Refresh"),
			CompleteReloadSpin({ version: reloaded.refreshVersion }),
		],
	}
}

const withPreset = (search: Search, timePreset: string): Search => ({
	...search,
	startTime: undefined,
	endTime: undefined,
	timePreset,
})

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode }) =>
			loadExplorer({ ...model, window, nowMs, windowZone: context.timeZone }, context, mode),
		CompletedLoadSignalPresence: ({ result }) => ({
			model: { ...model, presence: AsyncData.settle(model.presence, result) },
		}),
		GotExplorerMessage: ({ message: inner }) =>
			liftExplorer(
				model,
				LogsExplorer.update(model.explorer, inner, explorerInput(model, context)),
				context,
			),
		ClickedReload: () => reload(model, context),
		TickedAutoRefresh: () => reload(model, context),
		ClickedJumpToLatest: () => {
			const jumped = liftExplorer(model, LogsExplorer.jumpToLatest(model.explorer), context)
			const next = reload(jumped.model, context)
			return { ...next, commands: [...(jumped.commands ?? []), ...(next.commands ?? [])] }
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		ClickedResetTimeRange: () => navigate(model, withPreset(model.search, DEFAULT_PRESET)),
		ClickedWidenRange: () => navigate(model, withPreset(model.search, WIDEN_TIME_PRESET)),
		ClickedClearSearch: () =>
			navigate(
				{ ...model, explorer: LogsExplorer.withSearchText(model.explorer, "") },
				{ ...model.search, search: undefined, traceId: undefined },
			),
		ClickedClearFilters: () =>
			navigate(
				{ ...model, explorer: LogsExplorer.withSearchText(model.explorer, "") },
				{ ...model.search, ...LogsExplorer.withoutFilters(LogsExplorer.logsQueryOf(model.search)) },
			),
		ClickedClearExclusions: () =>
			navigate(model, {
				...model.search,
				...LogsExplorer.withoutExclusions(LogsExplorer.logsQueryOf(model.search)),
			}),
		GotDetailInfraMessage: ({ message: inner }) => {
			const next = InfraCorrelation.update(model.detailInfra, inner)
			return {
				model: { ...model, detailInfra: next.model },
				commands: Command.mapMessages(next.commands ?? [], (m) =>
					Message.GotDetailInfraMessage({ message: m }),
				),
			}
		},
		GotSavedViewsMessage: ({ message: inner }) =>
			SavedViews.pageStep(model, inner, viewsExplorer([model.search]), toSavedViews, draftFromView),
		GotRefreshMenuMessage: ({ message: inner }) => {
			const next = Menu.update(model.refreshMenu, inner)
			const commands = Command.mapMessages(next.commands ?? [], (m) =>
				Message.GotRefreshMenuMessage({ message: m }),
			)
			const lifted = { ...model, refreshMenu: next.model }
			if (next.outMessage?._tag !== "SelectedRadio") return { model: lifted, commands }
			// The cadence lives in `?refresh=`, written in place (a replace, not a new entry).
			const seconds = Number(next.outMessage.value)
			return {
				...navigate(lifted, { ...model.search, refresh: seconds === 0 ? undefined : seconds }, true),
				commands,
			}
		},
		...advancedHandlers(model, context),
		// A preset: the absolute bounds leave the URL.
		GotTimePickerMessage: ({ message: inner }) =>
			pickerStep(
				model,
				inner,
				(picker) => Message.GotTimePickerMessage({ message: picker }),
				(patch) => navigate(model, { ...model.search, ...patch }).outMessage,
			),
	})

// A picked view replaces the search box's draft, and a debounce still pending from the old
// draft must not put it back over the view's search.
const draftFromView = (model: Model, search: SavedViews.ViewSearch): Model => ({
	...model,
	explorer: LogsExplorer.withSearchText(
		model.explorer,
		typeof search["search"] === "string" ? search["search"] : "",
	),
})

/** The view the old URL was stays the page's view as the URL moves on. */
const withRememberedView = (model: Model): Model => {
	const savedViews = SavedViews.remembered(model.savedViews, viewsExplorer([model.search]))
	return savedViews === model.savedViews ? model : { ...model, savedViews }
}

export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => routed(withRememberedView(model), route, context)
