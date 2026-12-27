import { formatWarehouseDateTime } from "@maple/query-client/datetime"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import type { ContributionLevel } from "@maple/views/kit/contribution-calendar.helpers"
import type { TooltipRow } from "@maple/views/kit/tooltip-host.helpers"
import { formatExactCount } from "@maple/views/lib/locale"
import type { Tone } from "@maple/ui/lib/tone"
import { DateTime, Number as Num, Array as Arr, Order, String as Str } from "effect"
import type { UserActivityDay } from "./data"

// The user page's activity calendar, its numbers: one square per UTC day over the last year, shaded by how much
// the user did that day, over the habits the days add up to (streaks, busiest weekday). Days are
// UTC because `user_activity_daily` rolls up UTC days.

/** The days the calendar covers: `user_activity_daily` keeps 365. */
export const CALENDAR_DAYS = 365

const DAY_MS = 86_400_000

export const WEEKDAY_NAMES = [
	"Sundays",
	"Mondays",
	"Tuesdays",
	"Wednesdays",
	"Thursdays",
	"Fridays",
	"Saturdays",
]

const pad = (value: number): string => Str.padStart(2, "0")(String(value))

const isoDay = (ms: number): string => {
	const at = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	return `${at.getUTCFullYear()}-${pad(Num.increment(at.getUTCMonth()))}-${pad(at.getUTCDate())}`
}

const dayStartMs = (day: string): number => {
	const [year, month = 1, date = 1] = Arr.map(Str.split("-")(day), Number)
	return Date.UTC(year, Num.decrement(month), date)
}

/** The calendar's UTC days, oldest first, ending today. */
export const calendarDays = (nowMs: number, count: number = CALENDAR_DAYS): ReadonlyArray<string> => {
	const today = Num.multiply(Math.floor(Num.divideUnsafe(nowMs, DAY_MS)), DAY_MS)
	return Arr.makeBy(count, (index) =>
		isoDay(Num.subtract(today, Num.multiply(Num.subtract(Num.decrement(count), index), DAY_MS))),
	)
}

/** A UTC day as the page's time range: its start and the next day's start. */
export const dayRange = (day: string): Readonly<{ startTime: string; endTime: string }> => {
	const startMs = dayStartMs(day)
	return {
		startTime: formatWarehouseDateTime(startMs),
		endTime: formatWarehouseDateTime(Num.sum(startMs, DAY_MS)),
	}
}

/** What a day's square counts: everything the user did, each request, session and product event. */
export const dayTotal = (day: UserActivityDay): number =>
	Num.sum(Num.sum(day.requests, day.sessions), day.events)

/** A day's failures: failed requests and error log lines. */
export const dayErrors = (day: UserActivityDay): number => Num.sum(day.failedRequests, day.errorLogs)

/**
 * A day's shade against the user's own active days, by quartile as GitHub does: a heavy API user
 * and a light one each spread over the whole ramp, and one huge day cannot wash out the rest.
 */
export const levelsOf = (totals: ReadonlyArray<number>): ((total: number) => ContributionLevel) => {
	const active = Arr.sort(
		Arr.filter(totals, (total) => total > 0),
		Order.Number,
	)
	const at = (quantile: number) =>
		active[Math.floor(Num.multiply(Num.decrement(active.length), quantile))] ?? 0
	const [q1, q2, q3] = [at(0.25), at(0.5), at(0.75)]
	return (total) => (total <= 0 ? 0 : total <= q1 ? 1 : total <= q2 ? 2 : total <= q3 ? 3 : 4)
}

export type CalendarFacts = Readonly<{
	activeDays: number
	/** Active days in a row up to today, or up to yesterday when today has nothing yet. */
	currentStreak: number
	longestStreak: number
	/** 0 is Sunday; `null` without activity. */
	busiestWeekday: number | null
	errorDays: number
	totals: Readonly<{ requests: number; sessions: number; events: number }>
}>

export const calendarFacts = (
	days: ReadonlyArray<string>,
	byDay: ReadonlyMap<string, UserActivityDay>,
): CalendarFacts => {
	const isActive = (day: string) => {
		const entry = byDay.get(day)
		return entry !== undefined && dayTotal(entry) > 0
	}
	const runs = Arr.reduce(days, { current: 0, longest: 0 }, (run, day) => {
		const current = isActive(day) ? Num.increment(run.current) : 0
		return { current, longest: Num.ReducerMax.combine(run.longest, current) }
	})
	const last = days[Num.decrement(days.length)]
	// Today is not over: a streak that held until yesterday still stands.
	const currentStreak =
		last !== undefined && !isActive(last)
			? Arr.reduce(Arr.dropRight(days, 1), 0, (run, day) => (isActive(day) ? Num.increment(run) : 0))
			: runs.current
	const entries = Arr.flatMap(days, (day) => {
		const entry = byDay.get(day)
		return entry === undefined ? [] : [entry]
	})
	const weekdayTotals = Arr.reduce(
		entries,
		Arr.makeBy(7, () => 0),
		(sums, entry) => {
			const weekday = DateTime.toDateUtc(DateTime.makeUnsafe(dayStartMs(entry.day))).getUTCDay()
			return Arr.map(sums, (sum, index) => (index === weekday ? Num.sum(sum, dayTotal(entry)) : sum))
		},
	)
	const busiest = Arr.reduce(weekdayTotals, { index: -1, total: 0 }, (best, total, index) =>
		total > best.total ? { index, total } : best,
	)
	const sum = (field: "requests" | "sessions" | "events") =>
		Arr.reduce(entries, 0, (total, entry) => Num.sum(total, entry[field]))
	return {
		activeDays: Arr.filter(days, isActive).length,
		currentStreak,
		longestStreak: runs.longest,
		busiestWeekday: busiest.index < 0 ? null : busiest.index,
		errorDays: Arr.filter(entries, (entry) => dayErrors(entry) > 0).length,
		totals: { requests: sum("requests"), sessions: sum("sessions"), events: sum("events") },
	}
}

const dayTitle = (day: string): string =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone: "UTC",
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
	}).format(dayStartMs(day))

const joinCounts = (parts: ReadonlyArray<string | null>, separator: string): string =>
	Arr.join(
		Arr.filter(parts, (part): part is string => part !== null),
		separator,
	)

/** A day's hover line: "Tue 17 Nov 2026: 412 requests, 3 sessions, 1 error". */
export const dayLine = (day: string, entry: UserActivityDay | undefined): string => {
	if (entry === undefined || (dayTotal(entry) === 0 && dayErrors(entry) === 0))
		return `${dayTitle(day)}: no activity`
	return `${dayTitle(day)}: ${joinCounts(
		[
			entry.requests > 0 ? countLabel(entry.requests, "request") : null,
			entry.sessions > 0 ? countLabel(entry.sessions, "session") : null,
			entry.events > 0 ? countLabel(entry.events, "event") : null,
			dayErrors(entry) > 0 ? countLabel(dayErrors(entry), "error") : null,
		],
		", ",
	)}`
}

/** A square's tooltip: the date as its title, then a row per kind the user did that day. */
export const dayTooltip = (
	day: string,
	entry: UserActivityDay | undefined,
): Readonly<{
	title: string
	rows: ReadonlyArray<TooltipRow>
	hasActivity: boolean
	hasErrors: boolean
}> => {
	const row = (label: string, count: number, tone: Tone): ReadonlyArray<TooltipRow> =>
		count > 0 ? [{ label, value: formatExactCount(count), tone }] : []
	// The timeline's colours: a request is neutral, a replay session blue, an event cyan, an error red.
	const rows =
		entry === undefined
			? []
			: [
					...row("Requests", entry.requests, "neutral"),
					...row("Sessions", entry.sessions, "done"),
					...row("Events", entry.events, "info"),
					...row("Errors", dayErrors(entry), "crit"),
				]
	const hasActivity = rows.length > 0
	return {
		title: dayTitle(day),
		// A quiet day keeps the rows card, so the card holds its width as the pointer crosses days.
		rows: hasActivity ? rows : [{ label: "No activity", value: "" }],
		hasActivity,
		hasErrors: entry !== undefined && dayErrors(entry) > 0,
	}
}

export const dayCount = (count: number): string => (count === 1 ? "1 day" : `${formatNumber(count)} days`)

export const totalsLine = (totals: CalendarFacts["totals"]): string => {
	const line = joinCounts(
		[
			totals.requests > 0 ? countLabel(totals.requests, "request") : null,
			totals.sessions > 0 ? countLabel(totals.sessions, "session") : null,
			totals.events > 0 ? countLabel(totals.events, "event") : null,
		],
		" · ",
	)
	return line === "" ? "No activity in the last year" : `${line} in the last year`
}
