import type {
	StatusPageComponentStatus,
	StatusPageIncidentImpact,
	StatusPageIncidentStatus,
} from "@maple/primitives"
import type { StatusPageDayBar, StatusPageDayState } from "@maple/domain/status-page"
import { DateTime, Number as Num, Array as Arr, String as Str } from "effect"

export const COMPONENT_STATUS_LABEL = {
	operational: "Operational",
	maintenance: "Under maintenance",
	degraded: "Degraded performance",
	partial_outage: "Partial outage",
	major_outage: "Major outage",
} as const satisfies Record<StatusPageComponentStatus, string>

/** The banner sentence for the overall status. */
export const HERO_SENTENCE = {
	operational: "We're fully operational",
	maintenance: "Scheduled maintenance in progress",
	degraded: "We're experiencing degraded performance",
	partial_outage: "We're experiencing a partial outage",
	major_outage: "We're experiencing a major outage",
} as const satisfies Record<StatusPageComponentStatus, string>

/** The page's title: its browser tab, feeds and search results. */
export const pageTitle = (name: string): string => `${name} status`

export const INCIDENT_STATUS_LABEL = {
	investigating: "Investigating",
	identified: "Identified",
	monitoring: "Monitoring",
	resolved: "Resolved",
	scheduled: "Scheduled",
	in_progress: "In progress",
	completed: "Completed",
} as const satisfies Record<StatusPageIncidentStatus, string>

export const IMPACT_LABEL = {
	none: "No impact",
	minor: "Minor",
	major: "Major",
	critical: "Critical",
} as const satisfies Record<StatusPageIncidentImpact, string>

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

const pad = (value: number): string => Str.padStart(2, "0")(String(value))

/** `Oct 28, 2026`, UTC: rendering at the edge must not depend on the colo's locale. */
export const formatDate = (ms: number): string => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`
}

/** `Oct 28, 2026, 14:05 UTC`. */
export const formatDateTime = (ms: number): string => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	return `${formatDate(ms)}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
}

/** `YYYY-MM-DD` day of a bar, as `Oct 28, 2026`. */
export const formatDay = (day: string): string => {
	const [year, month = 1, date = 1] = Arr.map(Str.split("-")(day), Number)
	return formatDate(Date.UTC(year, Num.decrement(month), date))
}

/** `just now`, `4 min ago`, `3 h ago`, `2 d ago`. The inline page script mirrors this. */
export const formatAge = (ageMs: number): string => {
	const minutes = Math.floor(Num.divideUnsafe(Num.ReducerMax.combine(0, ageMs), 60_000))
	if (minutes < 1) return "just now"
	if (minutes < 60) return `${minutes} min ago`
	const hours = Math.floor(Num.divideUnsafe(minutes, 60))
	if (hours < 48) return `${hours} h ago`
	return `${Math.floor(Num.divideUnsafe(hours, 24))} d ago`
}

/** How long an incident lasted: `under 1 min`, `45 min`, `1 h 15 min`, `2 d 3 h`. */
export const formatDuration = (durationMs: number): string => {
	const minutes = Math.floor(Num.divideUnsafe(Num.ReducerMax.combine(0, durationMs), 60_000))
	if (minutes < 1) return "under 1 min"
	if (minutes < 60) return `${minutes} min`
	const hours = Math.floor(Num.divideUnsafe(minutes, 60))
	if (hours < 24)
		return Num.remainder(minutes, 60) === 0
			? `${hours} h`
			: `${hours} h ${Num.remainder(minutes, 60)} min`
	const days = Math.floor(Num.divideUnsafe(hours, 24))
	return Num.remainder(hours, 24) === 0 ? `${days} d` : `${days} d ${Num.remainder(hours, 24)} h`
}

/** Floors so a day with any downtime never reads as 100%. */
export const formatPercent = (percent: number): string => {
	// Rounds off float error first: 99.84 must not floor from 99.83999999999999.
	const floored = Num.divideUnsafe(Math.floor(Number(Num.multiply(percent, 100).toFixed(6))), 100)
	return `${Str.replace(/\.?0+$/u, "")(floored.toFixed(2))}%`
}

export const DAY_STATE_LABEL = {
	none: "No data",
	ok: "Operational",
	maintenance: "Maintenance",
	degraded: "Degraded",
	down: "Outage",
} as const satisfies Record<StatusPageDayState, string>

/**
 * The tooltip of one bar: the day, what its checks recorded, and the incident or maintenance
 * marked on it. The counts are stated as they are; the colour carries the verdict.
 */
export const dayTitle = (
	bar: StatusPageDayBar,
	entry: { readonly tone: string; readonly title: string } | undefined,
): string => {
	const checkCount = `${bar.checks} ${bar.checks === 1 ? "check" : "checks"}`
	const checks =
		bar.checks === 0
			? DAY_STATE_LABEL.none
			: bar.downChecks > 0
				? `Down during ${bar.downChecks} of ${checkCount}`
				: bar.failures > 0
					? `${bar.failures} of ${checkCount} failed`
					: `No downtime, ${checkCount}`
	const marked =
		entry === undefined
			? ""
			: ` · ${entry.tone === "maintenance" ? "Maintenance" : "Incident"}: ${entry.title}`
	return `${formatDay(bar.day)}: ${checks}${marked}`
}
