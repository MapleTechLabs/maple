import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"
import { fillSeriesBuckets, scopeSummary } from "@maple/web-data/lib/tool-analytics"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { TimeWindow } from "../../../data/time-range"
import type { SortState } from "../../../kit/table-sort"
import type { ToolSeriesPoint, TotalsResult } from "../../../kit/tools/model"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ScopeRow } from "../../../kit/ScopeRow"
import { FacetSelect, ToolToolbar } from "../../../kit/ToolToolbar"
import { SESSIONS_LIMIT, type ToolErrors, type ToolSessions } from "../../../queries/agent-tool"
import type { Facets, ToolSeries } from "../../../queries/agent-tools"
import { AppRoute, hrefOf } from "../../../route"
import { TimeActions } from "../Parts"
import { ErrorModalFrame } from "./ErrorModalView"
import { type Search, ToolMessage as Message } from "./messages"
import type { ModalState } from "./modal-data"
import { DetailCharts } from "./ToolCharts"
import { ErrorsTable, prepare } from "./ToolErrors"
import { sessionsPanel } from "./ToolSessions"

/** A read as the view draws it: the Foldkit page's `AsyncData`, so the view reads as it did. */
type Slot<A> = Readonly<{ data: AsyncData.AsyncData<A, LoadFailure> }>

/** The page as its view reads it: the props, the Model and every read. */
export type ToolViewState = Readonly<{
	toolName: string
	search: Search
	window: TimeWindow | null
	nowMs: number
	series: Slot<ToolSeries>
	totals: Slot<TotalsResult>
	errors: Slot<ToolErrors>
	sessions: Slot<ToolSessions>
	facets: Slot<Facets>
	charts: Readonly<Record<string, Chart.Model>>
	themeColors: ThemeColors | null
	isChartReady: boolean
	isReloading: boolean
	errorsSort: SortState
	isErrorsExpanded: boolean
	errorModal: ModalState
}>
type Model = ToolViewState

type H = Html.H<Message>

export const rangeOf = (window: TimeWindow) => ({
	startMs: toEpochMs(window.startTime),
	endMs: toEpochMs(window.endTime),
})

const failureOf = <A>(data: AsyncData.AsyncData<A, LoadFailure>): LoadFailure | undefined =>
	Option.getOrUndefined(AsyncData.getError(data))

/** The sessions list under this page's tool and toolbar filters. */
export const sessionsSearch = (model: Pick<Model, "toolName" | "search">) => ({
	tools: [model.toolName],
	services: listOf(model.search.service),
	environments: listOf(model.search.env),
	models: listOf(model.search.model),
})

const listOf = (value: string | undefined) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), Arr.of))

const isPendingFirst = <A>(data: AsyncData.AsyncData<A, LoadFailure>): boolean =>
	!AsyncData.hasData(data) && failureOf(data) === undefined

/** The tool's name, what it does, then its call counts and when it was first and last called. */
const toolTitle = (h: H, model: Model, totals: TotalsResult, timeZone: string) => {
	const { current } = totals
	const subtitle: ReadonlyArray<View.Content<Message> | string> = [
		`${formatNumber(current.calls)} ${pluralize(current.calls, "call")} in ${formatNumber(current.sessions)} ${pluralize(current.sessions, "session")}`,
		...(totals.firstSeen > 0
			? [
					" · ",
					Timestamp(h, {
						value: totals.firstSeen,
						timeZone,
						nowMs: model.nowMs,
						prefix: "first seen",
					}),
				]
			: []),
		...(totals.lastSeen > 0
			? [
					" · ",
					RelativeTime(h, {
						value: totals.lastSeen,
						nowMs: model.nowMs,
						timeZone,
						variant: "orDate",
						prefix: "last call",
					}),
				]
			: []),
	]
	return DetailTitle(h, {
		kind: ["Agent tool"],
		title: [model.toolName],
		mono: true,
		description: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(totals.description), (description) => [description]),
		),
		meta: [Typography(h, { size: "ui", tone: "muted", mono: true, as: "p" }).children(subtitle)],
	})
}

/** The page title: the tool's header once its totals load. */
export const toolTitleContent = (h: H, model: Model, timeZone: string) =>
	AsyncData.matchData(model.totals.data, {
		onEmpty: () => DetailTitleSkeleton(h),
		onFailure: () => DetailTitle(h, { kind: ["Agent tool"], title: [model.toolName], mono: true }),
		onData: (totals) => toolTitle(h, model, totals, timeZone),
	})

const toolbar = (h: H, model: Model, isWaiting: boolean) => {
	const facets = Option.getOrUndefined(AsyncData.getData(model.facets.data))
	const select = (facet: "service" | "model" | "env", options: Facets["services"]) =>
		FacetSelect(h, {
			id: `agent-tool-${facet}`,
			label: facet,
			value: model.search[facet],
			options,
			onPick: (value) => Message.PickedFacet({ facet, value }),
		})
	return ToolToolbar(h, {
		selects: [
			select("service", facets?.services ?? []),
			select("model", facets?.models ?? []),
			select("env", facets?.environments ?? []),
		],
		isFailingOnly: model.search.failing === true,
		onToggleFailingOnly: Message.ToggledFailingOnly(),
		isWaiting,
	})
}

const timeActions = (h: H, model: Model, timeZone: string) =>
	TimeActions(h, {
		pickerId: "agent-tool-time-range",
		search: model.search,
		window: model.window,
		timeZone,
		isReloading: model.isReloading,
		isFailed: false,
		onReset: Message.ClickedResetTimeRange(),
		onReload: Message.ClickedReload(),
		onPicked: (patch) => Message.PickedTimeRange({ patch }),
		onRejected: Message.RejectedTimeRange(),
	})

/** The calls a failure rate is out of. Failing only leaves nothing but failures: no rate then. */
const rateCallsOf = (model: Model, totals: TotalsResult): number =>
	model.search.failing === true ? 0 : totals.current.calls

const isFilteredOf = ({ search }: Model): boolean =>
	search.failing === true ||
	search.service !== undefined ||
	search.model !== undefined ||
	search.env !== undefined

const loadedView = (h: H, model: Model, totals: TotalsResult, timeZone: string, isRoute: boolean) => {
	const { window, themeColors } = model
	if (window === null || themeColors === null) return null
	const isWaiting = AsyncData.isRefreshing(model.totals.data)
	const range = rangeOf(window)
	const series = Option.match(AsyncData.getData(model.series.data), {
		onNone: (): ReadonlyArray<ToolSeriesPoint> => [],
		// The route fills empty buckets; the lab hands the view its fixture's series as they are.
		onSome: (value) =>
			isRoute
				? fillSeriesBuckets(
						value.data,
						range.startMs,
						range.endMs,
						chartBucketSecondsBetween(range.startMs, range.endMs),
					)
				: value.data,
	})
	const sessions = AsyncData.getOrElse(model.sessions.data, () => ({ data: [] })).data
	return VStack(h).children(
		isRoute
			? []
			: [h.div.class("px-(--page-gutter) pt-5 pb-4").children(toolTitle(h, model, totals, timeZone))],
		toolbar(h, model, isWaiting),
		ScopeRow(h, {
			chips: model.search.model === undefined ? [] : [{ kind: "model", value: model.search.model }],
			summary: scopeSummary(totals.current, totals.current.calls, model.toolName),
			onRemove: () => Message.RemovedModelChip(),
			onClearAll: Message.RemovedModelChip(),
		}),
		DetailCharts(h, {
			series,
			charts: model.charts,
			theme: themeColors,
			timeZone,
			isWaiting,
			read: { isLoading: isPendingFirst(model.series.data), failure: failureOf(model.series.data) },
		}),
		ErrorsTable(h, {
			rows: AsyncData.getOrElse(model.errors.data, () => ({ data: [] })).data,
			tool: model.toolName,
			toolCalls: rateCallsOf(model, totals),
			isFiltered: isFilteredOf(model),
			range,
			selected: model.search.error,
			sort: model.errorsSort,
			isExpanded: model.isErrorsExpanded,
			isLoading: isPendingFirst(model.errors.data),
			failure: failureOf(model.errors.data),
			isWaiting,
			nowMs: model.nowMs,
			timeZone,
		}),
		sessionsPanel(h, {
			rows: sessions,
			tool: model.toolName,
			listHref: hrefOf(AppRoute.AgentSessions({ search: sessionsSearch(model) })),
			isCapped: sessions.length >= SESSIONS_LIMIT,
			isLoading: isPendingFirst(model.sessions.data),
			failure: failureOf(model.sessions.data),
			isWaiting,
			nowMs: model.nowMs,
			timeZone,
		}),
		errorModalView(h, model, totals, range, timeZone),
	)
}

/** Mounted from the row, so a stale `?error=` the window no longer holds opens nothing. */
const errorModalView = (
	h: H,
	model: Model,
	totals: TotalsResult,
	range: Readonly<{ startMs: number; endMs: number }>,
	timeZone: string,
) => {
	const rows = AsyncData.getOrElse(model.errors.data, () => ({ data: [] })).data
	const prepared = prepare(rows, range).rows
	const selected = Option.flatMap(
		Arr.findFirstIndex(prepared, (row) => row.fingerprint === model.errorModal.fingerprint),
		(index) => Option.map(Arr.get(prepared, index), (group) => ({ index, group })),
	)
	return ErrorModalFrame(
		h,
		model.errorModal,
		Option.getOrUndefined(
			Option.map(selected, ({ index, group }) => ({
				tool: model.toolName,
				listHref: hrefOf(
					AppRoute.AgentSessions({ search: { ...sessionsSearch(model), hasErrors: true } }),
				),
				group,
				position: { index, total: prepared.length },
				toolFailures: Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.calls)),
				toolCalls: rateCallsOf(model, totals),
				range,
				session: model.search.session,
				variant: model.search.variant,
				timeZone,
				nowMs: model.nowMs,
			})),
		),
		Message.ClickedClose(),
	)
}

const loadingView = (h: H) =>
	VStack(h, { gap: "5", className: "px-(--page-gutter) py-6" }).children(
		Skeleton(h, { className: "h-14 w-full max-w-2xl" }),
		Skeleton(h, { className: "h-64" }),
		Skeleton(h, { className: "h-64" }),
	)

/** The page over the totals read; the lab draws it without the route's time controls. */
export const toolDetailBody = (
	h: H,
	model: Model,
	options: Readonly<{ timeZone: string; isRoute: boolean }>,
) =>
	AsyncData.matchData(model.totals.data, {
		onEmpty: () => loadingView(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: `Couldn't load ${model.toolName}`,
				onRetry: Message.ClickedReload(),
			}),
		onData: (totals) =>
			model.themeColors === null || !model.isChartReady
				? loadingView(h)
				: loadedView(h, model, totals, options.timeZone, options.isRoute),
	})

/** The page: the tool's header, its time controls, and the body over the totals read. */
export const ToolPageView = (h: H, model: Model, timeZone: string) =>
	h.div.class("contents").children(
		DashboardPage(
			h,
			{
				titleContent: toolTitleContent(h, model, timeZone),
				actions: timeActions(h, model, timeZone),
				scrollClassName: "p-0",
			},
			[toolDetailBody(h, model, { timeZone, isRoute: true })],
		),
	)
