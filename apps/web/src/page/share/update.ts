import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import { encodeJson } from "@maple/views/data/request-key"
import { TimeRangeSchema } from "@maple/domain/http"
import { resolveTimeRangeWindow } from "@maple/query-engine"
import {
	REFRESH_INTERVAL_OPTIONS,
	resolveRefreshIntervalSeconds,
	variableValuesFromSearch,
} from "../../route/dashboard-controls"
import { Option, Schema, Array as Arr, Record as Rec } from "effect"
import { Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import { AppRoute, hrefOf } from "../../route"
import { validTimeZone } from "../../platform/time-zone"
import * as Menu from "@maple/views/ui/menu"
import { type PageReturn, PageOutMessage } from "../contract"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { localSectionView, withActiveTab, withSectionCollapsed } from "../dashboards/kit/section-view-state"
import {
	DATA_UNAVAILABLE_MESSAGE,
	FetchBatch,
	GoToSignIn,
	ReadFrame,
	ResolveClock,
	ResolveReloadClock,
	ResolveShare,
	WaitFlushFrame,
} from "./command"
import { Message } from "./message"
import type { Model, QueuedBatch, SharedDashboard, ShareWindow, WidgetState } from "./model"

type Return = PageReturn<Model, Message>
type Route = { readonly token: string; readonly search: Model["search"] }

const BATCH_MAX = 4
const DEFAULT_SHARE_TIME_RANGE = { type: "relative", value: "1h" } as const
const decodeTimeRange = Schema.decodeUnknownOption(TimeRangeSchema)

/** The zone the share page resolves and draws in: the link's valid `?tz=`, else the page's own. */
export const shareTimeZoneOf = (search: Model["search"], pageTimeZone: string): string =>
	search.tz === undefined ? pageTimeZone : Option.getOrElse(validTimeZone(search.tz), () => pageTimeZone)

/** `?from`/`?to`, then `?range`, then the board's own range. */
export const resolveShareWindow = (
	model: Model,
	share: SharedDashboard,
	pageTimeZone: string,
): ShareWindow | null => {
	const { search } = model
	const options = {
		snap: model.clockRead !== "Reload",
		nowMs: model.nowMs,
		timeZone: shareTimeZoneOf(search, pageTimeZone),
	}
	if (search.from !== undefined && search.to !== undefined)
		// TODO(range-label): format an absolute window with `formatTimeRangeDisplay`.
		return { startTime: search.from, endTime: search.to, label: `${search.from} - ${search.to}` }
	if (search.range !== undefined) {
		const range = resolveTimeRangeWindow({ type: "relative", value: search.range }, options)
		if (range !== null) return { ...range, label: presetLabel(search.range) }
	}
	const timeRange = Option.getOrElse(
		decodeTimeRange(share.dashboard.timeRange),
		() => DEFAULT_SHARE_TIME_RANGE,
	)
	const resolved =
		resolveTimeRangeWindow(timeRange, options) ??
		resolveTimeRangeWindow(DEFAULT_SHARE_TIME_RANGE, options)
	if (resolved === null) return null
	return {
		...resolved,
		label:
			timeRange.type === "relative"
				? presetLabel(timeRange.value)
				: `${resolved.startTime} - ${resolved.endTime}`,
	}
}

export const shareOf = (model: Model): SharedDashboard | null =>
	model.resolve._tag === "Ready" ? model.resolve.share : null

export const refreshSecondsOf = (model: Model): number => {
	const share = shareOf(model)
	return resolveRefreshIntervalSeconds(model.search.refresh, share?.dashboard.refreshIntervalSeconds)
}

const variableValuesOf = (model: Model): Record<string, string> => ({
	...variableValuesFromSearch(model.search),
})

const liveBatches = (
	batches: ReadonlyArray<QueuedBatch>,
	requested: Model["requested"],
): ReadonlyArray<QueuedBatch> =>
	Arr.flatMap(batches, (batch) => {
		const requests = Arr.filter(batch.requests, (request) => requested[request.widgetId] === request.key)
		return requests.length === 0 ? [] : [{ ...batch, requests }]
	})

/** Every reported widget whose request key moved, in batches of four. */
const flush = (model: Model): Return => {
	const share = shareOf(model)
	const window = model.window
	if (share === null || window === null) return { model }
	const variableValues = variableValuesOf(model)
	const variablesKey = encodeJson(variableValues)
	const pending = Arr.flatMap(share.dashboard.widgets, (widget) => {
		const maxDataPoints = model.options[widget.id]
		if (maxDataPoints === undefined) return []
		// A pinned range moves on its own grid step, so a tick refetches the tile when it does.
		const pinned =
			widget.timeRange === undefined
				? null
				: resolveTimeRangeWindow(widget.timeRange, {
						snap: model.clockRead !== "Reload",
						nowMs: model.nowMs,
					})
		const key = encodeJson([window.startTime, window.endTime, variablesKey, maxDataPoints, pinned])
		return model.requested[widget.id] === key
			? []
			: [{ widgetId: widget.id, key, maxDataPoints, transform: widget.dataSource.transform }]
	})
	if (pending.length === 0) return { model }
	const batches = Array.from({ length: Math.ceil(pending.length / BATCH_MAX) }, (_, i) => ({
		startTime: window.startTime,
		endTime: window.endTime,
		variableValues,
		requests: pending.slice(i * BATCH_MAX, (i + 1) * BATCH_MAX),
	}))
	const [first, ...rest] = batches
	const requested = {
		...model.requested,
		...Rec.fromEntries(Arr.map(pending, (request) => [request.widgetId, request.key])),
	}
	return {
		model: {
			...model,
			requested,
			states: {
				...model.states,
				...Rec.fromEntries(
					Arr.map(
						Arr.filter(pending, (request) => model.states[request.widgetId] === undefined),
						(request) => [request.widgetId, { _tag: "Loading" } as const],
					),
				),
			},
			queuedBatches: [...liveBatches(model.queuedBatches, requested), ...rest],
			sentBatchId: first === undefined ? model.sentBatchId : model.sentBatchId + 1,
		},
		commands:
			first === undefined
				? []
				: [FetchBatch({ token: model.token, batchId: model.sentBatchId + 1, ...first })],
	}
}

const withWindow = (model: Model, pageTimeZone: string): Model => {
	const share = shareOf(model)
	return share === null || model.nowMs === 0
		? model
		: { ...model, window: resolveShareWindow(model, share, pageTimeZone) }
}

/** A tick keeps the snapped window: only failed tiles and tiles whose window moved refetch. */
const reload = (model: Model, pageTimeZone: string): Return => {
	const requested =
		model.clockRead === "Reload"
			? {}
			: Rec.filter(model.requested, (key, widgetId) => model.failedKeys[widgetId] !== key)
	return flush(withWindow({ ...model, requested, failedKeys: {} }, pageTimeZone))
}

export const init = (route: Route): Return => ({
	model: {
		token: route.token,
		search: route.search,
		resolve: { _tag: "Loading" },
		clockRead: "Navigation",
		window: null,
		options: {},
		requested: {},
		failedKeys: {},
		isFlushScheduled: false,
		queuedBatches: [],
		sentBatchId: 0,
		states: {},
		gridWidth: 0,
		charts: {},
		tableSorts: {},
		themeColors: null,
		chartRuntime: { _tag: "Loading" },
		refreshMenu: Menu.init("share-refresh-menu"),
		nowMs: 0,
		isFramed: false,
		variables: {},
		sectionView: {},
	},
	commands: [ReadFrame(), ResolveClock(), ResolveShare({ token: route.token }), LoadChartRuntime()],
})

/** A new search (`?refresh=`, `?range=`): the window re-resolves and changed keys refetch. */
export const routeChanged = (model: Model, route: Route, pageTimeZone: string): Return =>
	flush(withWindow({ ...model, search: route.search }, pageTimeZone))

const decodeInterval = (value: string): Option.Option<number> => {
	const seconds = Number(value)
	return Arr.some(REFRESH_INTERVAL_OPTIONS, (option) => option === seconds)
		? Option.some(seconds)
		: Option.none()
}

export const update = (model: Model, message: Message, pageTimeZone: string): Return =>
	Message.match<Return>(message, {
		CompletedResolveClock: ({ nowMs }) => ({ model: withWindow({ ...model, nowMs }, pageTimeZone) }),
		CompletedResolveShare: ({ token, resolve }) =>
			token !== model.token ? { model } : { model: withWindow({ ...model, resolve }, pageTimeZone) },
		MeasuredWidget: ({ widgetId, maxDataPoints }) => {
			if (model.options[widgetId] === maxDataPoints) return { model }
			const next = { ...model, options: { ...model.options, [widgetId]: maxDataPoints } }
			return next.isFlushScheduled
				? { model: next }
				: { model: { ...next, isFlushScheduled: true }, commands: [WaitFlushFrame()] }
		},
		MeasuredGrid: ({ width }) => ({ model: { ...model, gridWidth: width } }),
		CompletedFlushFrame: () => flush({ ...model, isFlushScheduled: false }),
		CompletedFetchBatch: ({ batchId, keys, states, variables }) => {
			// Only the batch sent last advances the queue, so a reload's batches never overlap.
			const isCurrent = batchId === model.sentBatchId
			const [next, ...rest] = isCurrent ? liveBatches(model.queuedBatches, model.requested) : []
			// A widget the answer left out settles as a failure instead of loading forever.
			const missing: WidgetState = { _tag: "Error", message: DATA_UNAVAILABLE_MESSAGE, kind: "runtime" }
			const settled = {
				...Rec.fromEntries(Arr.map(Rec.keys(keys), (widgetId) => [widgetId, missing])),
				...states,
			}
			const live = Arr.filter(
				Rec.toEntries(settled),
				([widgetId]) => model.requested[widgetId] === keys[widgetId],
			)
			const isLive = live.length > 0
			const failedKeys = Arr.reduce(live, model.failedKeys, (failed, [widgetId, state]) =>
				state._tag === "Error"
					? { ...failed, [widgetId]: keys[widgetId] ?? "" }
					: Rec.remove(failed, widgetId),
			)
			return {
				model: {
					...model,
					queuedBatches: isCurrent ? rest : model.queuedBatches,
					sentBatchId: next === undefined ? model.sentBatchId : model.sentBatchId + 1,
					// A batch whose widgets all moved on is skipped whole, its variables included.
					variables: isLive && variables !== undefined ? variables : model.variables,
					failedKeys,
					states: { ...model.states, ...Rec.fromEntries(live) },
				},
				commands:
					next === undefined
						? []
						: [FetchBatch({ token: model.token, batchId: model.sentBatchId + 1, ...next })],
			}
		},
		ClickedReload: () => ({ model: { ...model, clockRead: "Reload" }, commands: [ResolveReloadClock()] }),
		TickedAutoRefresh: () => ({
			model: { ...model, clockRead: "AutoRefresh" },
			commands: [ResolveReloadClock()],
		}),
		CompletedResolveReloadClock: ({ nowMs }) => reload({ ...model, nowMs }, pageTimeZone),
		...chartEnvHandlers(model),
		GotChartMessage: ({ widgetId, message: inner }) => {
			const next = Chart.update(model.charts[widgetId] ?? Chart.init(), inner)
			return {
				model: { ...model, charts: { ...model.charts, [widgetId]: next.model } },
				commands: Command.mapMessages(next.commands ?? [], (chart) =>
					Message.GotChartMessage({ widgetId, message: chart }),
				),
			}
		},
		ClickedSortColumn: ({ widgetId, field, isText }) => {
			const current = model.tableSorts[widgetId] ?? { key: null, dir: "desc" as const }
			const next =
				current.key === field
					? current.dir === "asc"
						? { key: null, dir: current.dir }
						: { key: field, dir: "asc" as const }
					: { key: field, dir: isText ? ("asc" as const) : ("desc" as const) }
			return { model: { ...model, tableSorts: { ...model.tableSorts, [widgetId]: next } } }
		},
		GotRefreshMenuMessage: ({ message: inner }) => {
			const next = Menu.update(model.refreshMenu, inner)
			const commands = Command.mapMessages(next.commands ?? [], (menu) =>
				Message.GotRefreshMenuMessage({ message: menu }),
			)
			const picked =
				next.outMessage === undefined ? Option.none<number>() : decodeInterval(next.outMessage.value)
			return Option.match(picked, {
				onNone: () => ({ model: { ...model, refreshMenu: next.model }, commands }),
				onSome: (refresh) => ({
					model: { ...model, refreshMenu: next.model },
					commands,
					outMessage: PageOutMessage.RequestedNavigation({
						url: hrefOf(
							AppRoute.Share({ token: model.token, search: { ...model.search, refresh } }),
						),
						isReplace: true,
					}),
				}),
			})
		},
		CompletedReadFrame: ({ isFramed }) => ({ model: { ...model, isFramed } }),
		AppliedShareAppearance: () => ({ model }),
		ClickedSectionChevron: ({ sectionId, collapsed }) => ({
			model: {
				...model,
				sectionView: localSectionView(withSectionCollapsed(model.sectionView, sectionId, collapsed)),
			},
		}),
		ClickedSectionTab: ({ sectionId, tabId }) => ({
			model: {
				...model,
				sectionView: localSectionView(withActiveTab(model.sectionView, sectionId, tabId)),
			},
		}),
		ClickedSignIn: () => ({ model, commands: [GoToSignIn()] }),
		StartedSignInRedirect: () => ({ model }),
	})
