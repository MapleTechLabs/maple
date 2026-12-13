import type { StatusPageComponentStatus, StatusPageIncidentImpact } from "@maple/primitives"
import {
	badChecks,
	classifyDay,
	incidentComponentStatus,
	STATUS_PAGE_HISTORY_DAYS,
	STATUS_PAGE_WINDOW_DAYS,
	type StatusPageDayBar,
	type StatusPageDayState,
	type StatusPageIncidentHistoryEntry,
	type StatusPagePublicSnapshot,
	type StatusPageSnapshotComponent,
	utcDay,
} from "@maple/domain/status-page"
import { INCIDENT_STATUS_LABEL, MONTHS } from "./format"
import { Number as Num, DateTime, Option, Array as Arr, String as Str } from "effect"

// Paging and calendar rules for the page. The inline script mirrors `windowBounds`,
// `monthCells` and the labels; `script.test.ts` holds the two to the same answers.

const DAY_MS = 86_400_000

const dayMs = (day: string): number => {
	const [year, month = 1, date = 1] = Arr.map(Str.split("-")(day), Number)
	return Date.UTC(year, Num.decrement(month), date)
}

export const shiftDay = (day: string, offset: number): string =>
	utcDay(Num.sum(dayMs(day), Num.multiply(offset, DAY_MS)))

/** `Oct 2026` for a `YYYY-MM-DD` day. */
export const monthLabel = (day: string): string => {
	const [year, month = "1"] = Str.split("-")(day)
	return `${MONTHS[Num.decrement(Number(month))] ?? ""} ${year}`
}

/** Index range `[from, to)` of window `page` (0 is the latest) in `length` days; `from` may be negative. */
export const windowBounds = (
	length: number,
	page: number,
): { readonly from: number; readonly to: number } => {
	const to = Num.subtract(length, Num.multiply(page, STATUS_PAGE_WINDOW_DAYS))
	return { from: Num.subtract(to, STATUS_PAGE_WINDOW_DAYS), to }
}

/** The window's bars, padded with empty days before the oldest one the snapshot carries. */
export const windowDays = (
	days: ReadonlyArray<StatusPageDayBar>,
	page: number,
): ReadonlyArray<StatusPageDayBar> => {
	const last = days.at(-1)
	if (last === undefined) return []
	const { from } = windowBounds(days.length, page)
	return Array.from({ length: STATUS_PAGE_WINDOW_DAYS }, (_, offset) => {
		const index = Num.sum(from, offset)
		return (
			days[index] ?? {
				day: shiftDay(last.day, Num.subtract(index, Num.decrement(days.length))),
				checks: 0,
				failures: 0,
				downChecks: 0,
			}
		)
	})
}

/** `Jul 2026 - Oct 2026`: the months a window spans. */
export const rangeLabel = (days: ReadonlyArray<StatusPageDayBar>): string => {
	const first = days[0]?.day
	const last = days.at(-1)?.day
	return first === undefined || last === undefined ? "" : `${monthLabel(first)} - ${monthLabel(last)}`
}

/** Components that draw bars. */
export const barComponents = (
	components: ReadonlyArray<StatusPageSnapshotComponent>,
): ReadonlyArray<StatusPageSnapshotComponent> =>
	Arr.filter(components, (component) => component.showUptime && component.days.length > 0)

/**
 * Windows worth paging through: back to the oldest day any component was checked or had an
 * incident marked on it, at least one.
 */
export const windowCount = (
	components: ReadonlyArray<StatusPageSnapshotComponent>,
	entries: ReadonlyArray<CalendarEntry>,
	nowMs: number,
): number =>
	Arr.reduce(barComponents(components), 1, (count, component) => {
		const marks = componentMarks(component.id, entries, nowMs)
		return Option.match(
			Arr.findFirstIndex(component.days, (bar) => bar.checks > 0 || marks.has(bar.day)),
			{
				onNone: () => count,
				onSome: (oldest) =>
					Num.ReducerMax.combine(
						count,
						Num.increment(
							Math.floor(
								Num.divideUnsafe(
									Num.subtract(Num.decrement(component.days.length), oldest),
									STATUS_PAGE_WINDOW_DAYS,
								),
							),
						),
					),
			},
		)
	})

/** Monday-first weeks of a month: day numbers, 0 for the padding cells. `month` is 1 to 12. */
export const monthCells = (year: number, month: number): ReadonlyArray<number> => {
	const lead = Num.remainder(
		Num.sum(
			DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(year, Num.decrement(month), 1))).getUTCDay(),
			6,
		),
		7,
	)
	const length = DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(year, month, 0))).getUTCDate()
	const cells = Num.multiply(Math.ceil(Num.divideUnsafe(Num.sum(lead, length), 7)), 7)
	return Array.from({ length: cells }, (_, index) => {
		const date = Num.increment(Num.subtract(index, lead))
		return date >= 1 && date <= length ? date : 0
	})
}

/** `YYYY-MM` of the month `back` months before the one holding `day`. */
export const monthBefore = (day: string, back: number): string => {
	const [year, month = 1] = Arr.map(Str.split("-")(day), Number)
	const index = Num.subtract(Num.sum(Num.multiply(year, 12), Num.decrement(month)), back)
	return `${Math.floor(Num.divideUnsafe(index, 12))}-${Str.padStart(2, "0")(String(Num.increment(Num.remainder(index, 12))))}`
}

/** Months the calendar pages through: back to the one holding the oldest day of history. */
export const calendarMonthCount = (today: string): number => {
	const [year, month = 1] = Arr.map(Str.split("-")(today), Number)
	const [oldYear, oldMonth = 1] = Arr.map(
		Str.split("-")(shiftDay(today, Num.subtract(1, STATUS_PAGE_HISTORY_DAYS))),
		Number,
	)
	return Num.increment(
		Num.sum(Num.multiply(Num.subtract(year, oldYear), 12), Num.subtract(month, oldMonth)),
	)
}

/** How a calendar day is marked: the worst incident impact, else maintenance. */
export type CalendarTone = Exclude<StatusPageComponentStatus, "operational"> | "notice"

const TONE_RANK = {
	notice: 0,
	maintenance: 1,
	degraded: 2,
	partial_outage: 3,
	major_outage: 4,
} as const satisfies Record<CalendarTone, number>

export interface CalendarEntry {
	readonly id: string
	readonly title: string
	readonly tone: CalendarTone
	readonly impact: StatusPageIncidentImpact
	readonly kind: StatusPageHistoryKind
	readonly status: string
	/** Listed on the page, so the calendar can link to it. */
	readonly listed: boolean
	readonly startedAt: number
	readonly resolvedAt: number | null
	readonly componentIds: ReadonlyArray<string>
}

type StatusPageHistoryKind = StatusPageIncidentHistoryEntry["kind"]

const toneOf = (entry: Pick<StatusPageIncidentHistoryEntry, "kind" | "impact">): CalendarTone => {
	const status = incidentComponentStatus(entry)
	return status === "operational" ? "notice" : status
}

/**
 * The year's incidents for the calendar: the index, with what the page lists (including
 * break-glass ones not yet imported) taking precedence. Upcoming maintenance has no days yet.
 */
export const calendarEntries = (snapshot: StatusPagePublicSnapshot): ReadonlyArray<CalendarEntry> => {
	const listed = Arr.filter(
		snapshot.incidents,
		(incident) => !(incident.kind === "maintenance" && incident.status === "scheduled"),
	)
	const listedIds = new Set(Arr.map(snapshot.incidents, (incident) => incident.id))
	const fromIndex = Arr.map(
		Arr.filter(
			snapshot.incidentHistory,
			(entry) => !Arr.some(listed, (incident) => incident.id === entry.id),
		),
		(entry) => ({
			...entry,
			status:
				entry.resolvedAt === null
					? "Ongoing"
					: INCIDENT_STATUS_LABEL[entry.kind === "incident" ? "resolved" : "completed"],
		}),
	)
	const fromList = Arr.map(listed, (incident) => ({
		id: incident.id,
		title: incident.title,
		kind: incident.kind,
		impact: incident.impact,
		startedAt: incident.startedAt,
		resolvedAt: incident.resolvedAt,
		componentIds: incident.componentIds,
		status: INCIDENT_STATUS_LABEL[incident.status],
	}))
	return Arr.map(
		[...fromList, ...fromIndex].sort((a, b) => Num.subtract(b.startedAt, a.startedAt)),
		(entry) => ({ ...entry, tone: toneOf(entry), listed: listedIds.has(entry.id) }),
	)
}

export interface CalendarDay {
	readonly tone: CalendarTone
	/** Indexes into the entries, newest first. */
	readonly entries: ReadonlyArray<number>
}

/** Each UTC day an entry touched, from its start to its resolution (or today), within the history. */
export const calendarDays = (
	entries: ReadonlyArray<CalendarEntry>,
	nowMs: number,
): ReadonlyMap<string, CalendarDay> => {
	// Days as integers while counting, strings only once per distinct day: this runs on every render.
	const todayN = Math.floor(Num.divideUnsafe(nowMs, DAY_MS))
	const oldestN = Num.subtract(Num.increment(todayN), STATUS_PAGE_HISTORY_DAYS)
	const byDay = new Map<number, { tone: CalendarTone; entries: Array<number> }>()
	Arr.forEach(entries, (entry, index) => {
		const firstN = Num.ReducerMax.combine(Math.floor(Num.divideUnsafe(entry.startedAt, DAY_MS)), oldestN)
		const endN = Num.ReducerMin.combine(
			Math.floor(Num.divideUnsafe(Num.ReducerMin.combine(entry.resolvedAt ?? nowMs, nowMs), DAY_MS)),
			todayN,
		)
		Arr.forEach(
			Array.from(
				{ length: Num.ReducerMax.combine(0, Num.increment(Num.subtract(endN, firstN))) },
				(_, offset) => Num.sum(firstN, offset),
			),
			(dayN) => {
				const current = byDay.get(dayN)
				if (current === undefined) {
					byDay.set(dayN, { tone: entry.tone, entries: [index] })
					return
				}
				if (TONE_RANK[entry.tone] > TONE_RANK[current.tone]) current.tone = entry.tone
				current.entries.push(index)
			},
		)
	})
	return new Map(Array.from(byDay, ([dayN, day]) => [utcDay(Num.multiply(dayN, DAY_MS)), day] as const))
}

/** The worst incident or maintenance on one day of a component's bar, and what it does to the day. */
export interface BarMark {
	readonly entry: CalendarEntry
	/** `operational` for an incident with no impact: named in the tooltip, no colour. */
	readonly status: StatusPageComponentStatus
}

/** Per UTC day, the worst entry naming the component; days without one are absent. */
export const componentMarks = (
	componentId: string,
	entries: ReadonlyArray<CalendarEntry>,
	nowMs: number,
): ReadonlyMap<string, BarMark> => {
	const own = Arr.filter(entries, (entry) => entry.componentIds.includes(componentId))
	if (own.length === 0) return new Map()
	return new Map(
		Arr.flatMap([...calendarDays(own, nowMs)], ([day, mark]) => {
			const entry = Option.getOrUndefined(
				Arr.findFirst(mark.entries, (index) => own[index]?.tone === mark.tone).pipe(
					Option.flatMap((index) => Arr.get(own, index)),
				),
			)
			if (entry === undefined) return []
			const status: StatusPageComponentStatus = mark.tone === "notice" ? "operational" : mark.tone
			return [[day, { entry, status }] as const]
		}),
	)
}

/** A day's state with the incidents marked on it. */
export const barState = (bar: StatusPageDayBar, mark: BarMark | undefined): StatusPageDayState =>
	classifyDay(bar, mark?.status)

/**
 * How much of a day went wrong, 0 to 1: the larger of the failed share of its checks and the
 * part of the UTC day the marked incident covered (to `nowMs` while it is ongoing).
 */
export const dayTroubleShare = (bar: StatusPageDayBar, mark: BarMark | undefined, nowMs: number): number => {
	const checks = shareOf(badChecks(bar), bar.checks)
	if (mark === undefined || mark.status === "operational" || mark.status === "maintenance") {
		return toShare(checks)
	}
	const start = dayMs(bar.day)
	const from = Num.max(mark.entry.startedAt, start)
	const to = Num.min(Num.min(mark.entry.resolvedAt ?? nowMs, nowMs), Num.sum(start, DAY_MS))
	return toShare(Num.max(checks, shareOf(Num.subtract(to, from), DAY_MS)))
}

/** `part` of `whole`, 0 when the whole is empty. */
const shareOf = (part: number, whole: number): number => Option.getOrElse(Num.divide(part, whole), () => 0)

const toShare = Num.clamp({ minimum: 0, maximum: 1 })

/**
 * The class carrying a strip's height. The page's CSP allows no style attributes, so each height
 * is a rule in the page's stylesheet; the script's `fcls` mirrors this.
 */
export const fillClass = (percent: number): string => `f${Str.replace(".", "_")(String(percent))}`

/** A degraded day's trouble share as a CSS percentage, one decimal. */
export const troublePercent = (share: number): number => Num.round(Num.multiply(share, 100), 1)
