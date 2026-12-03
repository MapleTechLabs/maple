// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { ContributionCalendar } from "@maple/views/kit/ContributionCalendar"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	CALENDAR_DAYS,
	calendarDays,
	calendarFacts,
	dayCount,
	dayLine,
	dayRange,
	dayTooltip,
	dayTotal,
	levelsOf,
	totalsLine,
	WEEKDAY_NAMES,
} from "./calendar"
import type { UserActivityDay, UserCalendar } from "./data"

// The user page's activity calendar card (Effect UI): one square per UTC day over the last year,
// and the habits the days add up to (`calendar.ts` holds the numbers).

export type ActivityCalendarOptions<M> = Readonly<{
	calendar: UserCalendar
	/** Asks for the calendar again after its read failed. */
	onRetry?: M
	nowMs: number
	/** The page scoped to one UTC day; the squares link to it. */
	dayHref?: (range: Readonly<{ startTime: string; endTime: string }>) => string
}>

/** The calendar's frame while its read is out or after it failed, about the calendar's height. */
const Placeholder = <M>(h: Html.H<M>, child: View.Content<M>) =>
	HStack(h, { justify: "center", className: "h-44 px-4" }).children(child)

/** One habit under the calendar: the value over its label. */
const Fact = <M>(h: Html.H<M>, label: string, value: string, isError = false) =>
	VStack(h, { gap: "0.5", className: "min-w-0" }).children(
		Typography(h, {
			size: "sm",
			weight: "medium",
			numeric: true,
			tone: isError ? "error" : "foreground",
		}).children(value),
		Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(label),
	)

/** What a year of rows draws: the squares (links aside) and the habits under them. */
const deriveCalendar = (rows: ReadonlyArray<UserActivityDay>, nowMs: number) => {
	const days = calendarDays(nowMs)
	const byDay = new Map(Arr.map(rows, (row) => [row.day, row] as const))
	const levelOf = levelsOf(Arr.map(rows, dayTotal))
	const cells = Arr.map(days, (day) => {
		const entry = byDay.get(day)
		const tooltip = dayTooltip(day, entry)
		return {
			day,
			level: levelOf(entry === undefined ? 0 : dayTotal(entry)),
			label: dayLine(day, entry),
			tooltip,
		}
	})
	return { cells, facts: calendarFacts(days, byDay) }
}

// The header and body read the same year, and a page render keeps its rows: derive once per rows array.
const derived = new WeakMap<ReadonlyArray<UserActivityDay>, Readonly<{ nowMs: number; value: Derived }>>()
type Derived = ReturnType<typeof deriveCalendar>

const calendarOf = (rows: ReadonlyArray<UserActivityDay>, nowMs: number): Derived => {
	const known = derived.get(rows)
	if (known?.nowMs === nowMs) return known.value
	const value = deriveCalendar(rows, nowMs)
	derived.set(rows, { nowMs, value })
	return value
}

const CalendarBody = <M>(
	h: Html.H<M>,
	rows: ReadonlyArray<UserActivityDay>,
	options: ActivityCalendarOptions<M>,
) => {
	const { cells, facts } = calendarOf(rows, options.nowMs)
	return VStack(h, { gap: "0" }).children(
		ContributionCalendar(h, {
			ariaLabel: "Activity per UTC day over the last year",
			className: "px-4 pt-4 pb-3",
			summary: "Days in UTC",
			days: Arr.map(cells, ({ day, level, label, tooltip }) => ({
				day,
				level,
				label,
				tooltip: {
					content: tooltip.rows.length === 0 ? "No activity" : " ",
					title: tooltip.title,
					rows: tooltip.rows,
					icon: tooltip.hasErrors ? "CircleWarningIcon" : "CalendarIcon",
					tone: tooltip.hasErrors ? "crit" : "neutral",
					...(options.dayHref !== undefined &&
						tooltip.rows.length > 0 && { footer: "Click to see this day" }),
				},
				...(options.dayHref !== undefined && { href: options.dayHref(dayRange(day)) }),
			})),
		}),
		h.div
			.class(
				"grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border-subtle px-4 py-3 @lg/panel:grid-cols-5",
			)
			.children(
				Fact(h, "Active days", `${formatNumber(facts.activeDays)} of ${CALENDAR_DAYS}`),
				Fact(h, "Current streak", dayCount(facts.currentStreak)),
				Fact(h, "Longest streak", dayCount(facts.longestStreak)),
				Fact(
					h,
					"Busiest on",
					facts.busiestWeekday === null
						? EMPTY_VALUE
						: (WEEKDAY_NAMES[facts.busiestWeekday] ?? EMPTY_VALUE),
				),
				Fact(h, "Days with an error", formatNumber(facts.errorDays), facts.errorDays > 0),
			),
	)
}

/** The card's header line: the year's totals once they are in, else just the range. */
const headerLine = (calendar: UserCalendar, nowMs: number): string =>
	calendar === "loading" || "failure" in calendar
		? "Last year"
		: totalsLine(calendarOf(calendar.days, nowMs).facts.totals)

/** The Activity tab's calendar card: the last year, a square per day, and the habits under it. */
export const ActivityCalendar = <M>(h: Html.H<M>, options: ActivityCalendarOptions<M>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Daily activity",
			action: Typography(h, { size: "xs", tone: "muted" }).children(
				headerLine(options.calendar, options.nowMs),
			),
		}),
		options.calendar === "loading"
			? Placeholder(h, SkeletonBlock(h, { height: "32" }))
			: "failure" in options.calendar
				? Placeholder(
						h,
						ErrorState(h, {
							failure: options.calendar.failure,
							title: "Couldn't load this user's last year",
							variant: "quiet",
							onRetry: options.onRetry,
						}),
					)
				: CalendarBody(h, options.calendar.days, options),
	)
