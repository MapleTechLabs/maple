import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { formatSpan } from "../alert-time"
import { currentRegion } from "../../platform/region"
import { Number as Num, Array as Arr, Order, String as Str } from "effect"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { isSameUtcDay, UPTIME_CERTIFICATE_WARNING_DAYS } from "@maple/domain/uptime"
import { type StatusPageDayBar, uptimePercent } from "@maple/domain/status-page"

// Pure reads of an uptime monitor shared by the Uptime tab, the monitor page and the service card.

export type UptimeMonitor = V2UptimeMonitor

export type RecentCheck = UptimeMonitor["state"]["recent"][number]

/** The status a reader sees: `degraded` is not down yet but its latest checks failed. */
export type DisplayStatus = "up" | "down" | "degraded" | "pending" | "paused"

export const displayStatus = (monitor: UptimeMonitor): DisplayStatus => {
	const { status, consecutive_failures: failures } = monitor.state
	if (status === "paused" || !monitor.enabled) return "paused"
	if (status === "down") return "down"
	if (failures > 0) return "degraded"
	return status === "pending" ? "pending" : "up"
}

export const STATUS_TONE = {
	up: "ok",
	down: "crit",
	degraded: "warn",
	pending: "neutral",
	paused: "neutral",
} as const satisfies Record<DisplayStatus, Tone>

const STATUS_RANK = { down: 0, degraded: 1, up: 2, pending: 2, paused: 3 } as const satisfies Record<
	DisplayStatus,
	number
>

/** Down first, then degraded, paused last; the list's own order inside each. */
export const byStatus = Order.mapInput(
	Order.Number,
	(monitor: UptimeMonitor) => STATUS_RANK[displayStatus(monitor)],
)

/** A cadence in seconds as `30s`, `5m`, `24h`. */
export const formatEvery = (seconds: number): string => formatSpan(Num.multiply(seconds, 1000))

const sinceChange = (monitor: UptimeMonitor, nowMs: number): string | null => {
	const changed = monitor.state.status_changed_at
	return changed === null ? null : formatSpan(Num.subtract(nowMs, toEpochMs(changed)))
}

/** The chip text, sentence case: "Down 6m", "Degraded", "Paused". */
export const statusLabel = (monitor: UptimeMonitor, nowMs: number): string => {
	const status = displayStatus(monitor)
	switch (status) {
		case "down": {
			const since = sinceChange(monitor, nowMs)
			return since === null ? "Down" : `Down ${since}`
		}
		case "degraded":
			return "Degraded"
		case "pending":
			return "Pending"
		case "paused":
			return "Paused"
		case "up":
			return "Up"
	}
}

/** Where this region's checks run from. */
export const PROBE_LOCATION = { us: "Ashburn, US", eu: "Frankfurt, Germany" }[currentRegion]

export const KIND_LABEL = {
	http: "HTTP",
	tcp: "TCP",
	dns: "DNS",
	multistep: "Multi-step",
	heartbeat: "Heartbeat",
} as const satisfies Record<UptimeMonitor["kind"], string>

/** A URL without its scheme, as the list shows it. */
export const bareUrl = (url: string): string => Str.replace(/^https?:\/\//u, "")(url)

/** `Every 1d`, or the cron line and its zone: when a heartbeat is expected. */
export const heartbeatScheduleLabel = (
	config: Extract<UptimeMonitor["config"], { type: "heartbeat" }>,
): string =>
	config.schedule.type === "interval"
		? `Every ${formatEvery(config.schedule.seconds)}`
		: `Cron ${config.schedule.expression} (${config.schedule.timezone})`

/** `3 steps from api.acme.dev/login`: a multi-step check's size and where it starts. */
export const stepsLine = (config: Extract<UptimeMonitor["config"], { type: "multistep" }>): string => {
	const count = `${config.steps.length} ${config.steps.length === 1 ? "step" : "steps"}`
	const first = config.steps[0]
	return first === undefined ? count : `${count} from ${bareUrl(first.url)}`
}

/** The second line of a monitor: what it checks. */
export const targetLine = (monitor: UptimeMonitor, nowMs: number): string => {
	const config = monitor.config
	switch (config.type) {
		case "http":
			return bareUrl(config.url)
		case "tcp":
			return `${config.host}:${config.port}`
		case "dns":
			return `${config.record_type} ${config.hostname}${config.expected === undefined ? "" : ` = ${config.expected}`}`
		case "multistep":
			return stepsLine(config)
		case "heartbeat": {
			const ping = monitor.state.last_ping_at
			const pinged =
				ping === null
					? "no ping yet"
					: `last ping ${formatSpan(Num.subtract(nowMs, toEpochMs(ping)))} ago`
			return `${heartbeatScheduleLabel(config)}, ${formatEvery(config.grace_seconds)} grace · ${pinged}`
		}
	}
}

/** The detail page's request line: `GET https://…`, `host:port`, `MX example.com`. */
export const requestLine = (monitor: UptimeMonitor): string => {
	const config = monitor.config
	switch (config.type) {
		case "http":
			return `${config.method ?? "GET"} ${config.url}`
		case "tcp":
			return `${config.host}:${config.port}`
		case "dns":
			return `${config.record_type} ${config.hostname}`
		case "multistep":
			return stepsLine(config)
		case "heartbeat":
			return `${heartbeatScheduleLabel(config)}, ${formatEvery(config.grace_seconds)} grace`
	}
}

/** Share of passing checks, or `null` with none. */
export const uptimeShare = (recent: ReadonlyArray<RecentCheck>): number | null =>
	recent.length === 0
		? null
		: Num.divideUnsafe(Arr.filter(recent, (check) => check.ok).length, recent.length)

/** `99.98%` over daily bars, floored like the public page so downtime never reads 100; null without checks. */
export const formatDaysUptime = (days: ReadonlyArray<StatusPageDayBar>): string | null => {
	const percent = uptimePercent(days)
	return percent === null
		? null
		: `${Num.divideUnsafe(Math.floor(Number(Num.multiply(percent, 100).toFixed(6))), 100).toFixed(2)}%`
}

/** `99.58%`, floored so a failed check never reads 100; whole shares drop the decimals. */
export const formatShare = (share: number | null): string => {
	if (share === null) return "–"
	// `toFixed` first: 0.55 * 10,000 can land just under 5,500, which must still read "55%".
	const percent = Num.divideUnsafe(Math.floor(Number(Num.multiply(share, 10_000).toFixed(6))), 100)
	return Number.isInteger(percent) ? `${percent}%` : `${percent.toFixed(2)}%`
}

export type LatencyPercentiles = Readonly<{ p50: number | null; p95: number | null; p99: number | null }>

/** Nearest-rank p50, p95 and p99 of the recent durations, each `null` with none. */
export const latencyPercentiles = (recent: ReadonlyArray<RecentCheck>): LatencyPercentiles => {
	const sorted = Arr.flatMap(recent, (check) =>
		check.duration_ms === null ? [] : [check.duration_ms],
	).sort((a, b) => Num.subtract(a, b))
	const at = (q: number) =>
		sorted.length === 0
			? null
			: (sorted[
					Num.ReducerMin.combine(
						Num.decrement(sorted.length),
						Num.decrement(Math.ceil(Num.multiply(sorted.length, q))),
					)
				] ?? null)
	return { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

/** How a check, or a bucket of checks, reads on a strip or scatter. */
export type CheckHealth = "fast" | "slower" | "slow" | "someFailed" | "mostlyFailed" | "none"

/** Latency over these multiples of the window's median reads as slower and slow. */
const SLOWER_FACTOR = 1.5

const SLOW_FACTOR = 2

/** Failures first (most of the bucket failing is red, some is amber), then latency against the median. */
export const checkHealth = (
	checks: Readonly<{ total: number; failed: number; latencyMs: number | null }>,
	medianMs: number | null,
): CheckHealth => {
	if (checks.total === 0) return "none"
	if (checks.failed > 0)
		return Num.multiply(checks.failed, 2) >= checks.total ? "mostlyFailed" : "someFailed"
	if (checks.latencyMs === null || medianMs === null || medianMs <= 0) return "fast"
	if (checks.latencyMs > Num.multiply(medianMs, SLOW_FACTOR)) return "slow"
	return checks.latencyMs > Num.multiply(medianMs, SLOWER_FACTOR) ? "slower" : "fast"
}

export const formatMs = (ms: number | null): string =>
	ms === null
		? "–"
		: Num.round(ms, 0) >= 1000
			? `${Num.divideUnsafe(ms, 1000).toFixed(2)}s`
			: `${Num.round(ms, 0)}ms`

/** The status segments of the Uptime tab. */
export type StatusFilter = "all" | "down" | "degraded" | "paused"

export const matchesStatus = (monitor: UptimeMonitor, filter: StatusFilter): boolean =>
	filter === "all" || displayStatus(monitor) === filter

/** Name or target contains the query, case-insensitively. */
export const matchesQuery = (monitor: UptimeMonitor, query: string, nowMs: number): boolean => {
	const needle = Str.toLowerCase(Str.trim(query))
	return (
		needle === "" ||
		Str.includes(needle)(Str.toLowerCase(monitor.name)) ||
		Str.includes(needle)(Str.toLowerCase(targetLine(monitor, nowMs)))
	)
}

export type UptimeSummary = Readonly<{
	total: number
	up: number
	down: number
	degraded: number
	paused: number
	share: number | null
}>

export const summarize = (monitors: ReadonlyArray<UptimeMonitor>): UptimeSummary => {
	const count = (status: DisplayStatus) =>
		Arr.filter(monitors, (monitor) => displayStatus(monitor) === status).length
	const active = Arr.filter(monitors, (monitor) => displayStatus(monitor) !== "paused")
	return {
		total: monitors.length,
		up: count("up"),
		down: count("down"),
		degraded: count("degraded"),
		paused: count("paused"),
		share: uptimeShare(Arr.flatMap(active, (monitor) => monitor.state.recent)),
	}
}

const DAY_MS = 86_400_000

/**
 * The certificate line of an HTTPS monitor: `Dec 25, 2026 (40 days left)`, toned `warn` inside the
 * alert's warning window and `crit` once expired. Null before a check has read a certificate.
 */
export const certificateSummary = (
	monitor: UptimeMonitor,
	nowMs: number,
): { readonly text: string; readonly tone: Tone | null } | null => {
	const certificate = monitor.state.last_check?.certificate
	if (certificate === undefined) return null
	const expiresAt = toEpochMs(certificate.expires_at)
	const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(expiresAt)
	const days = Math.floor(Num.divideUnsafe(Num.subtract(expiresAt, nowMs), DAY_MS))
	if (expiresAt <= nowMs) return { text: `Expired ${date}`, tone: "crit" }
	const left =
		days === 0
			? isSameUtcDay(expiresAt, nowMs)
				? "expires today"
				: "expires tomorrow"
			: days === 1
				? "1 day left"
				: `${days} days left`
	return {
		text: `${date} (${left})`,
		tone:
			Num.subtract(expiresAt, nowMs) < Num.multiply(UPTIME_CERTIFICATE_WARNING_DAYS, DAY_MS)
				? "warn"
				: null,
	}
}
