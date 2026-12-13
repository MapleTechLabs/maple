// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every uptime monitor panel reads, and the pieces several of them draw. */
import * as Num from "effect/Number"
import type * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { formatAlertDateTime, formatAlertTime } from "@maple/web-data/alerts/form-utils"
import type { UptimeMonitor } from "../../../kit/uptime/derive"
import type { UptimeMonitorModel } from "./def"
import { UptimeMonitorMessage as Msg } from "./messages"
import type { CheckStats, UptimeWindow } from "./stats"

export type H = Html.H<Msg>

export type ChartContext = Readonly<{ theme: ThemeColors; timeZone: string; nowMs: number }>

/** The window's checks as the panels draw them: loading, failed, or loaded (maybe another window's, refreshing). */
export type StatsRead =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; stats: CheckStats }>

/** What the page's panels read: the Model, the monitor and the reads around it. */
export type UptimeView = Readonly<{
	model: UptimeMonitorModel
	monitor: UptimeMonitor
	nowMs: number
	timeZone: string
	stats: StatsRead
	/** A switched window shows the previous figures until its own land; they are dimmed meanwhile. */
	isStatsRefreshing: boolean
	/** `null` until they sync. */
	destinations: ReadonlyArray<AlertDestinationRow> | null
	incidents: ReadonlyArray<AlertIncidentRow> | null
	grants: ReadonlyArray<Policy.Permission>
	/** The chart runtime and theme colours once both are in. */
	charts: ChartContext | null
	isChartRuntimeFailed: boolean
}>

export const statsOf = (v: UptimeView): CheckStats | null =>
	v.stats._tag === "Loaded" ? v.stats.stats : null

export const WINDOW_LABEL = { "1h": "last hour", "24h": "last 24 hours", "7d": "last 7 days" } as const

/** Time of day within an hour, the date as well over longer windows. */
export const timeLabel = (window: UptimeWindow, iso: string, timeZone: string): string =>
	window === "1h" ? formatAlertTime(iso, timeZone) : formatAlertDateTime(iso, timeZone)

/** The monitor's check interval, which sets where the response time line breaks. */
export const checkIntervalMs = (v: UptimeView): number => Num.multiply(v.monitor.interval_seconds, 1000)

/** A label and its value in one row of a facts panel. */
export const Fact = (h: H, label: string, value: View.Content<Msg> | string, valueClass?: string) =>
	HStack(h, { gap: "3", align: "baseline", justify: "between", className: "px-4 py-2.5 text-sm" }).children(
		Typography(h, { tone: "muted", className: "shrink-0 whitespace-nowrap" }).children(label),
		h.span.class(cn("min-w-0 break-words text-right tabular-nums", valueClass)).children(value),
	)

/** A line of prose under a facts panel's rows, in the rows' inset (the last check's error). */
export const FactNote = (h: H, text: string, toneClass: string) =>
	h.p.class(cn("px-4 py-2.5 text-sm", toneClass)).children(text)

/** One part of the stats read failed; the rest of the read landed. */
const PART_FAILURE: LoadFailure = {
	_tag: "@maple/web/uptime/StatsPartFailed",
	type: "api_error",
	code: "uptime_stats_part_unavailable",
	title: "Couldn't load this part",
	message: "The other figures are unaffected.",
	retryable: false,
	recovery: "retry",
}

export const PartError = (h: H, title: string, className: string) =>
	ErrorState(h, {
		failure: PART_FAILURE,
		title,
		onRetry: Msg.ClickedRetryStats(),
		variant: "quiet",
		className: cn("justify-center", className),
	})

/** A centred line in place of a chart. */
export const ChartNote = (h: H, text: string) =>
	h.p.class("py-16 text-center text-sm text-muted-foreground").children(text)
