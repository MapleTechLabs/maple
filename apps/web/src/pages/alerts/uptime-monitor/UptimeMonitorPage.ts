/** `/alerts/uptime/$monitorId`: one monitor's figures, charts, checks and setup. */
import { Component, Subscription } from "effect/ui"
import { Stream } from "effect"
import { pollTicks } from "../../../data/poll"
import { latestValueOf } from "../../../queries/result"
import type { UptimeWindow } from "./stats"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { MONITOR_NOT_FOUND_CODE, uptimeTabHref } from "../../../kit/uptime/commands"
import { displayStatus, requestLine } from "../../../kit/uptime/derive"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { StatRailLoading } from "../../../kit/StatRail"
import { UptimeStatusChip } from "../../../kit/UptimeParts"
import { AlertDestinationRows, RetrieveUptimeMonitor } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RefreshUptimeMonitor, RefreshUptimeStats, UptimeCheckStats } from "../../../queries/uptime"
import {
	ENTRY_MODEL,
	grantsOf,
	monitorIdOf,
	monitorOf,
	isOwnStats,
	type Queries,
	UPTIME_MONITOR_BREADCRUMBS,
	UptimeMonitorDef,
	type UptimeMonitorProps,
	valueOf,
} from "./def"
import {
	CheckMonitorNow,
	ReadUptimeClock,
	ToggleMonitorEnabled,
	UptimeMonitorMessage as Msg,
} from "./messages"
import { uptimeMonitorUpdate } from "./update"
import { ChecksPanel, HeartbeatPanel, LastCheckPanel, SetupPanel } from "./view-checks"
import { expectation, eyebrowLine, HeaderActions, IncidentBlock, KPI_COLUMNS, KpiRail } from "./view-header"
import { PhaseBreakdownPanel, ResponseTimePanel } from "./view-response"
import { ChecksScatterPanel } from "./view-scatter"
import type { H, StatsRead, UptimeView } from "./view-shared"

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const statsReadOf = (props: UptimeMonitorProps, stats: Queries["stats"], window: UptimeWindow): StatsRead => {
	const latest = latestValueOf(stats)
	const known = latest !== null && isOwnStats(props, latest) ? latest : null
	if (known !== null && known.window === window) return { _tag: "Loaded", stats: known }
	const failure = failureOf(stats)
	if (failure !== null) return { _tag: "Failed", failure }
	return known !== null ? { _tag: "Loaded", stats: known } : { _tag: "Loading" }
}

/** The synced rows, `null` until they arrive (or when sync is unavailable). */
const rowsOf = <A>(
	live: Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: string }> | null,
) => (live !== null && "rows" in live ? live.rows : null)

const NotFound = (h: H, rawMonitorId: string) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "Monitor not found",
			description: [
				"No uptime monitor has the id ",
				h.code.class("font-mono").children(rawMonitorId),
				".",
			],
			back: { href: uptimeTabHref(), label: "Back to uptime" },
		}),
	])

const Body = (h: H, v: UptimeView) => {
	const { monitor } = v
	return [
		displayStatus(monitor) === "down" && IncidentBlock(h, v),
		KpiRail(h, v),
		h.div
			.class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]")
			.children(
				VStack(h, { gap: "4", shrink: true }).children(
					monitor.heartbeat_url !== null && HeartbeatPanel(h, monitor.heartbeat_url),
					monitor.kind !== "heartbeat" && ResponseTimePanel(h, v),
					monitor.config.type === "http" && PhaseBreakdownPanel(h, v),
					ChecksScatterPanel(h, v),
					ChecksPanel(h, v),
				),
				VStack(h, { gap: "4" }).children(LastCheckPanel(h, v), SetupPanel(h, v)),
			),
	]
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const uptimeMonitorImpl: Parameters<typeof UptimeMonitorDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadUptimeClock.make({})),
	update: uptimeMonitorUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs(UPTIME_MONITOR_BREADCRUMBS),
		Subscription.make("uptime-monitor-poll", monitorIdOf($.props) !== null, (hasMonitor) =>
			hasMonitor ? pollTicks("1 minute").pipe(Stream.map(() => Msg.TickedPoll())) : Stream.empty,
		),
	],
	view: (h, model) => {
		const props = h.props
		const page = (() => {
			if (monitorIdOf(props) === null) return NotFound(h, props.monitorId)
			const failure = failureOf(h.queries.monitor)
			const monitor = monitorOf(props, h.queries.monitor)
			if (failure !== null && (monitor === null || failure.code === MONITOR_NOT_FOUND_CODE))
				return failure.code === MONITOR_NOT_FOUND_CODE
					? NotFound(h, props.monitorId)
					: DashboardPage(h, {}, [
							ErrorState(h, {
								failure,
								title: "Couldn't load the monitor",
								onRetry: Msg.ClickedRetry(),
							}),
						])
			if (monitor === null)
				return DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
					StatRailLoading(h, 6, 3, KPI_COLUMNS),
					h.div.class("h-56").children(ChartSkeleton(h, "line")),
				])
			const nowMs = model.nowMs ?? 0
			const timeZone = props.context.timeZone
			const theme = valueOf(h.queries.themeColors)
			const stats = h.queries.stats
			const v: UptimeView = {
				model,
				monitor,
				nowMs,
				timeZone,
				stats: statsReadOf(h.props, stats, model.window),
				// A picked window dims the last one while it loads; a poll changes the figures in place.
				isStatsRefreshing:
					AsyncResult.isSuccess(stats) && stats.waiting && stats.value.window !== model.window,
				destinations: valueOf(h.queries.destinations),
				incidents: rowsOf(valueOf(h.queries.incidents)),
				grants: grantsOf(props, h.queries.grants),
				charts:
					theme !== null && AsyncResult.isSuccess(h.queries.chartRuntime)
						? { theme, timeZone, nowMs }
						: null,
				isChartRuntimeFailed: AsyncResult.isFailure(h.queries.chartRuntime),
			}
			const expects = expectation(monitor)
			// Without figures to keep, the panels say it and offer the retry.
			const isStatsOld = v.stats._tag === "Loaded" && failureOf(stats) !== null
			const staleNote =
				failure !== null
					? "Couldn't refresh this monitor, so its status may be old. Maple tries again every minute."
					: isStatsOld
						? "Couldn't refresh the check results, so these figures may be old. Maple tries again every minute."
						: null
			return DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: [eyebrowLine(monitor)],
						title: [monitor.name],
						adornment: UptimeStatusChip(h, monitor, nowMs),
						meta: [
							Typography(h, { size: "xs", tone: "muted", mono: true }).children(
								requestLine(monitor),
								expects !== null && ` · ${expects}`,
							),
						],
					}),
					actions: HeaderActions(h, v),
					gap: "md",
				},
				[
					// Always mounted, so a screen reader hears the text arrive.
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: staleNote === null ? "sr-only" : undefined,
					})
						.attrs({ role: "status" })
						.children(staleNote !== null && staleNote),
					...Body(h, v),
				],
			)
		})()
		return h.div.class("contents").children(page)
	},
}

export const UptimeMonitorPageNoDeps = UptimeMonitorDef.make(uptimeMonitorImpl)

export const UptimeMonitorPage = UptimeMonitorPageNoDeps.pipe(
	Component.provide([
		RetrieveUptimeMonitor.layer,
		UptimeCheckStats.layer,
		AlertDestinationRows.layer,
		AlertIncidentRows.layer,
		ReadSessionGrants.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshUptimeMonitor.layer,
		RefreshUptimeStats.layer,
		ToggleMonitorEnabled.layer,
		CheckMonitorNow.layer,
		...appRequestsLayer,
	]),
)
