/** The uptime monitor page's header: its actions, the outage callout and the figures rail. */
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/domain/uptime"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { formatAlertTimeNear } from "@maple/web-data/alerts/form-utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { incidentHref } from "../../../kit/alert-links"
import { formatSpan } from "../../../kit/alert-time"
import { editMonitorHref, traceHref } from "../../../kit/uptime/commands"
import {
	displayStatus,
	formatEvery,
	formatMs,
	formatShare,
	KIND_LABEL,
	latencyPercentiles,
	STATUS_TONE,
	type UptimeMonitor,
	uptimeShare,
	heartbeatScheduleLabel,
} from "../../../kit/uptime/derive"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { UptimeMonitorMessage as Msg } from "./messages"
import { type H, statsOf, type UptimeView, WINDOW_LABEL } from "./view-shared"

/** "expects 2xx under 2000 ms", from the status and latency assertions. */
export const expectation = (monitor: UptimeMonitor): string | null => {
	if (monitor.config.type !== "http") return null
	const assertions = monitor.config.assertions ?? []
	const status = Arr.flatMap(assertions, (assertion) =>
		assertion.type === "status" && assertion.op === "is" ? [assertion.value] : [],
	)[0]
	const latency = Arr.flatMap(assertions, (assertion) =>
		assertion.type === "latency" ? [assertion.under_ms] : [],
	)[0]
	if (status === undefined && latency === undefined) return null
	return Arr.join(
		Arr.filter(
			["expects", status ?? "", latency === undefined ? "" : `under ${latency} ms`],
			(part) => part !== "",
		),
		" ",
	)
}

export const eyebrowLine = (monitor: UptimeMonitor): string =>
	monitor.kind === "heartbeat"
		? "Heartbeat monitor"
		: `${KIND_LABEL[monitor.kind]} monitor · every ${formatEvery(monitor.interval_seconds)}`

export const HeaderActions = (h: H, v: UptimeView) => {
	const { monitor, model } = v
	const grants = { grants: v.grants }
	return HStack(h, { gap: "2" }).children(
		GatedControl(h, grants, "uptime_monitors:manage", (isDisabled) =>
			Button(h, { size: "sm", variant: "outline", isLoading: model.isToggling, isDisabled }, [
				Icon(h, monitor.enabled ? "MediaPauseIcon" : "MediaPlayIcon"),
				monitor.enabled ? "Pause" : "Resume",
			]).on("click", Msg.ClickedToggle()),
		),
		GatedControl(h, grants, "uptime_monitors:manage", (isDisabled) => {
			const children = [Icon(h, "PencilIcon"), "Edit"] as const
			return isDisabled
				? Button(h, { size: "sm", variant: "outline", isDisabled }, children)
				: LinkButton(
						h,
						{ size: "sm", variant: "outline", href: editMonitorHref(monitor.id) },
						children,
					)
		}),
		monitor.config.type === "http" &&
			GatedControl(h, grants, "uptime_monitors:manage", (isDisabled) =>
				Button(h, { size: "sm", isLoading: model.isChecking, isDisabled }, [
					Icon(h, "ArrowRotateClockwiseIcon"),
					"Check now",
				]).on("click", Msg.ClickedCheckNow()),
			),
	)
}

/** The open outage incident of the monitor's backing alert rule, not its certificate warning. */
const openIncidentId = (v: UptimeView): string | null =>
	v.monitor.alert_rule_id === null
		? null
		: Arr.findFirst(
				v.incidents ?? [],
				(row) =>
					row.rule_id === v.monitor.alert_rule_id &&
					row.status === "open" &&
					row.group_key !== UPTIME_CERTIFICATE_GROUP_KEY,
			).pipe(
				Option.flatMapNullishOr((found) => found.id),
				Option.getOrNull,
			)

/** "Returning 503 since 14:02:18", the check's error, and the way to the failing trace. */
export const IncidentBlock = (h: H, v: UptimeView) => {
	const last = v.monitor.state.last_check
	const changed = v.monitor.state.status_changed_at
	const incidentId = openIncidentId(v)
	const hasTrace = last !== null && last.trace_id !== null
	// An alert, not a panel: an overflow-hidden panel in the page column shrinks to its border.
	return Alert(h, { variant: "crit" }).children(
		Icon(h, "CircleXmarkIcon"),
		AlertTitle(h).children(
			last === null || last.status_code === null ? "Failing" : `Returning ${last.status_code}`,
			changed !== null && " since ",
			changed !== null &&
				Timestamp(h, {
					value: changed,
					timeZone: v.timeZone,
					label: formatTimeInTimezone(changed, { timeZone: v.timeZone, withSeconds: true }),
				}),
		),
		last !== null && last.error !== null && AlertDescription(h).children(last.error),
		(incidentId !== null || hasTrace) &&
			AlertAction(h).children(
				incidentId !== null &&
					LinkButton(h, { size: "sm", variant: "outline", href: incidentHref(incidentId) }, [
						"Open incident",
					]),
				last !== null &&
					last.trace_id !== null &&
					LinkButton(h, { size: "sm", variant: "outline", href: traceHref(last.trace_id) }, [
						"Open failing trace",
						Icon(h, "ArrowRightIcon"),
					]),
			),
	)
}

const STATUS_WORD = {
	up: "Up",
	down: "Down",
	degraded: "Degraded",
	pending: "Pending",
	paused: "Paused",
} as const

/** `3m ago`, the absolute time on hover. */
const Ago = (h: H, v: UptimeView, iso: string) =>
	RelativeTime(h, { value: toEpochMs(iso), nowMs: v.nowMs, timeZone: v.timeZone })

const lastResult = (last: NonNullable<UptimeMonitor["state"]["last_check"]>) =>
	`${last.status_code === null ? (last.ok ? "Passed" : "Failed") : String(last.status_code)}${last.duration_ms === null ? "" : ` in ${formatMs(last.duration_ms)}`}`

/** Six figures in one row once the rail has room; the loading rail matches. */
export const KPI_COLUMNS = "@4xl/rail:grid-cols-6"

/** The figures over the page: status, the last check, uptime and the window's percentiles. */
export const KpiRail = (h: H, v: UptimeView) => {
	const { monitor, nowMs } = v
	const status = displayStatus(monitor)
	const changed = monitor.state.status_changed_at
	const last = monitor.state.last_check
	const isHeartbeat = monitor.kind === "heartbeat"
	const statusItem = StatRailItem(h, {
		eyebrow: "Status",
		value: STATUS_WORD[status],
		tone: STATUS_TONE[status],
		compact: true,
		subline:
			changed === null || status === "paused" || status === "pending"
				? monitor.config.type === "heartbeat"
					? heartbeatScheduleLabel(monitor.config)
					: `Every ${formatEvery(monitor.interval_seconds)}`
				: `for ${formatSpan(Num.subtract(nowMs, toEpochMs(changed)))}`,
	})
	const pingAt = monitor.state.last_ping_at
	const lastItem = isHeartbeat
		? StatRailItem(h, {
				eyebrow: "Last ping",
				value: pingAt === null ? "None yet" : Ago(h, v, pingAt),
				compact: true,
				subline:
					pingAt === null
						? "Waiting for the first ping"
						: formatAlertTimeNear(pingAt, v.timeZone, nowMs),
			})
		: StatRailItem(h, {
				eyebrow: "Last checked",
				value: last === null ? "Not yet" : Ago(h, v, last.at),
				tone: last !== null && !last.ok ? "crit" : "neutral",
				compact: true,
				subline:
					last !== null
						? lastResult(last)
						: displayStatus(monitor) === "paused"
							? "This monitor is paused"
							: "The first check runs shortly",
			})
	const recentCount = monitor.state.recent.length
	if (isHeartbeat) {
		const share = uptimeShare(monitor.state.recent)
		return StatRail(h, { columns: 3 }).children(
			statusItem,
			lastItem,
			StatRailItem(h, {
				eyebrow: "Uptime",
				value: formatShare(share),
				tone: share !== null && share < 1 ? "warn" : "neutral",
				compact: true,
				subline: `Over the last ${countLabel(recentCount, "check")}`,
			}),
		)
	}
	// The window's figures from the check spans; the recent ring until they arrive.
	const stats = statsOf(v)
	const recent = latencyPercentiles(monitor.state.recent)
	const figures =
		stats === null
			? {
					share: uptimeShare(monitor.state.recent),
					p50: recent.p50,
					p95: recent.p95,
					p99: recent.p99,
					scope: `last ${countLabel(recentCount, "check")}`,
					subline: `last ${countLabel(recentCount, "check")}`,
				}
			: {
					share:
						stats.checks === 0
							? null
							: Num.divideUnsafe(Num.subtract(stats.checks, stats.failures), stats.checks),
					p50: stats.p50Ms,
					p95: stats.p95Ms,
					p99: stats.p99Ms,
					scope: WINDOW_LABEL[stats.window],
					subline:
						stats.checks === 0
							? `No checks in the ${WINDOW_LABEL[stats.window]}`
							: `${formatNumber(stats.checks)} checks, ${formatNumber(stats.failures)} failed`,
				}
	const percentile = (label: string, value: number | null) =>
		StatRailItem(h, { eyebrow: label, value: formatMs(value), compact: true, subline: figures.scope })
	return StatRail(h, {
		columns: 3,
		isBusy: v.isStatsRefreshing,
		className: cn(KPI_COLUMNS, refreshingClass(v.isStatsRefreshing)),
	}).children(
		statusItem,
		lastItem,
		StatRailItem(h, {
			eyebrow: "Uptime",
			value: formatShare(figures.share),
			tone: figures.share !== null && figures.share < 1 ? "warn" : "neutral",
			compact: true,
			subline: figures.subline,
		}),
		percentile("P50", figures.p50),
		percentile("P95", figures.p95),
		percentile("P99", figures.p99),
	)
}
