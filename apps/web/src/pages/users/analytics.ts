/**
 * `/users`' overview: what the page draws from its reads. The stat tiles, the chart's columns and
 * lines, the retention grid's rows and the engagement spread, all in UTC days like the reads.
 */
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatNumber } from "@maple/ui/lib/format"
import type { DivergingColumn } from "@maple/views/charts/diverging-bars"
import type { RetentionCell, RetentionRow } from "@maple/views/kit/retention-grid.helpers"
import { DateTime, Number as Num, Array as Arr, Option, Order } from "effect"
import type {
	RetentionInterval,
	UsersActiveDay,
	UsersActivityData,
	UsersEngagementBucket,
	UsersLifecycleBucket,
	UsersLifecycleData,
	UsersRetentionCohort,
	UsersRetentionData,
} from "../../queries/users"

const DAY_MS = 86_400_000

/** A `YYYY-MM-DD` day's first instant, UTC. */
export const dayStartMs = (day: string): number => toEpochMs(`${day} 00:00:00`)

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** `Oct 6`, in UTC like the cohorts. */
const dayLabel = (ms: number): string => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	return `${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCDate()}`
}

/** `Oct 2026`. */
const monthLabel = (ms: number): string => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	return `${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCFullYear()}`
}

// --- the stat tiles -------------------------------------------------------------------------------

/** A tile's number and the same number one period earlier; `null` when the window does not reach it. */
export type Figure = Readonly<{ value: number; previous: number | null }>

/** A range picked to a day's last minute still holds the whole day. */
const END_SLACK_MS = 60_000

/**
 * The instant the reads were counted through: the window's end, or now when it ends later. A day,
 * a bucket or a period is whole only when it ended by then, whatever the clock says since.
 */
export const countedThrough = (nowMs: number, windowEndMs: number): number =>
	Num.ReducerMin.combine(nowMs, windowEndMs)

/** Whether a span ending at `endMs` was counted whole. */
const hasEnded = (endMs: number, throughMs: number): boolean => endMs <= Num.sum(throughMs, END_SLACK_MS)

/** The last day counted whole; a day cut short would read low, so none is no day at all. */
const lastWholeDay = (days: ReadonlyArray<UsersActiveDay>, throughMs: number): Option.Option<number> =>
	Arr.findLastIndex(days, (day) => hasEnded(Num.sum(dayStartMs(day.day), DAY_MS), throughMs))

const mean = (values: ReadonlyArray<number>): number =>
	values.length === 0
		? 0
		: Num.divideUnsafe(
				Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value)),
				values.length,
			)

/** Average daily actives over the seven days ending at `index`, against that day's monthly actives. */
const stickinessAt = (days: ReadonlyArray<UsersActiveDay>, index: number): number | null => {
	const day = days[index]
	// Fewer than seven days is not a week's average, and would not compare with one that is.
	if (day === undefined || day.monthly <= 0 || index < 6) return null
	const week = Arr.map(days.slice(Num.subtract(index, 6), Num.increment(index)), (each) => each.daily)
	return Num.divideUnsafe(mean(week), day.monthly)
}

/** A share, 0..1, and the same share one period earlier; `null` where there was nobody to divide by. */
export type Share = Readonly<{ value: number | null; previous: number | null }>

/** Stickiness on the last whole day and a week before it, as its numerator is a week's average. */
export const stickiness = (days: ReadonlyArray<UsersActiveDay>, throughMs: number): Share =>
	Option.match(lastWholeDay(days, throughMs), {
		onNone: () => ({ value: null, previous: null }),
		onSome: (index) => ({
			value: stickinessAt(days, index),
			previous: stickinessAt(days, Num.subtract(index, 7)),
		}),
	})

/** Percentage points between a share and the one before it: `+3 pts`. */
export const pointsText = ({ value, previous }: Share): string | undefined => {
	if (value === null || previous === null) return undefined
	const points = Num.round(Num.multiply(Num.subtract(value, previous), 100), 0)
	return `${points > 0 ? "+" : ""}${points} pts`
}

/** `+12%` or `-4%` against the earlier number; nothing when there is none to compare with. */
export const changeText = (figure: Figure): string | undefined => {
	if (figure.previous === null || figure.previous <= 0) return undefined
	const change = Num.divideUnsafe(Num.subtract(figure.value, figure.previous), figure.previous)
	const percent = Num.round(Num.multiply(Math.abs(change), 100), 0)
	if (percent === 0) return "0%"
	return `${change > 0 ? "+" : "-"}${percent}%`
}

/**
 * What the view says when the counts were read from a share of the users; `null` when every user
 * was counted. The share is a power of two, so it reads as "1 in 8".
 */
export const sampleNote = (data: UsersActivityData): string | null =>
	data.sampleRate >= 1 || data.sampleRate <= 0
		? null
		: `Estimated from 1 in ${Num.round(Num.divideUnsafe(1, data.sampleRate), 0)} users: this organization has too many to count each one.`

/** Whether nobody was active on any day: the identify on-ramp, not a page of zeros. */
export const hasNoActivity = (data: UsersActivityData): boolean =>
	Arr.every(data.days, (day) => day.monthly === 0 && day.daily === 0)

// --- the charts -----------------------------------------------------------------------------------

/** The lines the shares draw, by their legend name. */
export const SHARE_SERIES = { retained: "Retained", stickiness: "Stickiness" } as const

type ChartRow = Readonly<Record<string, string | number>>

const bucketAt = (day: string): string => DateTime.formatIso(DateTime.makeUnsafe(dayStartMs(day)))

/** One row per whole day with a week behind it: that day's stickiness. */
export const stickinessRows = (
	days: ReadonlyArray<UsersActiveDay>,
	throughMs: number,
): ReadonlyArray<ChartRow> =>
	Option.match(lastWholeDay(days, throughMs), {
		onNone: () => [],
		onSome: (last) =>
			Arr.flatMap(Arr.take(days, Num.increment(last)), (day, index) => {
				const share = stickinessAt(days, index)
				return share === null ? [] : [{ bucket: bucketAt(day.day), [SHARE_SERIES.stickiness]: share }]
			}),
	})

// --- lifecycle ------------------------------------------------------------------------------------

/** The overview's bucket when the URL names none: a day is mostly weekday, a month too slow to act on. */
export const DEFAULT_INTERVAL: RetentionInterval = "week"

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/** A bucket's name in a tooltip: `Mon, Nov 3`, `Week of Nov 3`, `Nov 2026`. */
const bucketLabel = (interval: RetentionInterval, startMs: number): string => {
	switch (interval) {
		case "day":
			return `${WEEKDAYS[DateTime.toDateUtc(DateTime.makeUnsafe(startMs)).getUTCDay()] ?? ""}, ${dayLabel(startMs)}`
		case "week":
			return `Week of ${dayLabel(startMs)}`
		case "month":
			return monthLabel(startMs)
	}
}

const bucketAxisLabel = (interval: RetentionInterval, startMs: number): string =>
	interval === "month"
		? (MONTHS[DateTime.toDateUtc(DateTime.makeUnsafe(startMs)).getUTCMonth()] ?? "")
		: dayLabel(startMs)

/** The days the reads look back for who was here before. */
const HISTORY_DAYS = 366

/** Whether the history, which starts on a UTC day, reaches back to `startMs`. */
const isKnown = (startMs: number, throughMs: number): boolean =>
	startMs >=
	Num.multiply(Num.subtract(Math.floor(Num.divideUnsafe(throughMs, DAY_MS)), HISTORY_DAYS), DAY_MS)

/** The buckets the history covers whole; one that began before it reads low, and all of it as new. */
const knownBuckets = (data: UsersLifecycleData, throughMs: number): ReadonlyArray<UsersLifecycleBucket> =>
	Arr.filter(data.buckets, (bucket) => isKnown(dayStartMs(bucket.bucket), throughMs))

/** Whether the bucket starting at `startMs` was cut short of its end by `throughMs`. */
const isRunning = (interval: RetentionInterval, startMs: number, throughMs: number): boolean =>
	!hasEnded(intervalAfter(interval, startMs, 1), throughMs)

export const activeIn = (bucket: UsersLifecycleBucket): number =>
	Num.sum(Num.sum(bucket.newUsers, bucket.reactivated), bucket.retained)

export const churnedIn = (bucket: UsersLifecycleBucket): number =>
	Num.sum(Num.sum(bucket.churnedNew, bucket.churnedReactivated), bucket.churnedRetained)

/**
 * One column per bucket for the diverging chart: retained, reactivated and new from the zero line
 * up, and everyone who churned under it.
 */
export const lifecycleColumns = (
	data: UsersLifecycleData,
	throughMs: number,
): ReadonlyArray<DivergingColumn> =>
	Arr.map(knownBuckets(data, throughMs), (bucket) => {
		const startMs = dayStartMs(bucket.bucket)
		return {
			key: bucket.bucket,
			label: bucketLabel(data.interval, startMs),
			axisLabel: bucketAxisLabel(data.interval, startMs),
			up: [bucket.retained, bucket.reactivated, bucket.newUsers],
			down: [churnedIn(bucket)],
			isPartial: isRunning(data.interval, startMs, throughMs),
		}
	})

const signed = (value: number): string => `${value > 0 ? "+" : ""}${formatNumber(value)}`

/** The hover card's totals: everyone active in the bucket, and the gain over the one before. */
export const lifecycleSummary = (
	column: DivergingColumn,
): ReadonlyArray<Readonly<{ label: string; value: string }>> => {
	const active = Arr.reduce(column.up, 0, (sum, value) => Num.sum(sum, value))
	const churned = Arr.reduce(column.down, 0, (sum, value) => Num.sum(sum, value))
	// Retained users were active before too, so the change is what joined less what left.
	const joined = Num.subtract(active, column.up[0] ?? 0)
	return [
		{ label: "Active", value: formatNumber(active) },
		{ label: "Net change", value: signed(Num.subtract(joined, churned)) },
	]
}

/** The columns' new users alone, for the chart of who joined. */
export const newUserColumns = (data: UsersLifecycleData, throughMs: number): ReadonlyArray<DivergingColumn> =>
	Arr.map(lifecycleColumns(data, throughMs), (column) => ({
		...column,
		up: [column.up[2] ?? 0],
		down: [],
	}))

const wholeBuckets = (data: UsersLifecycleData, throughMs: number): ReadonlyArray<UsersLifecycleBucket> =>
	Arr.filter(
		knownBuckets(data, throughMs),
		(bucket) => !isRunning(data.interval, dayStartMs(bucket.bucket), throughMs),
	)

/** Of the users active the bucket before, the share active in this one too; `null` when none were. */
const retainedShare = (bucket: UsersLifecycleBucket): number | null => {
	const before = Num.sum(bucket.retained, churnedIn(bucket))
	return before === 0 ? null : Num.divideUnsafe(bucket.retained, before)
}

/** One row per whole bucket that had users before it: the share of them who stayed. */
export const retainedRows = (data: UsersLifecycleData, throughMs: number): ReadonlyArray<ChartRow> =>
	Arr.flatMap(wholeBuckets(data, throughMs), (bucket) => {
		// A share needs the whole bucket before it too: that is who it divides by.
		const isComparable = isKnown(intervalAfter(data.interval, dayStartMs(bucket.bucket), -1), throughMs)
		const share = isComparable ? retainedShare(bucket) : null
		return share === null ? [] : [{ bucket: bucketAt(bucket.bucket), [SHARE_SERIES.retained]: share }]
	})

export type LifecycleStats = Readonly<{
	/** The last bucket that has ended, as the tooltip names it. */
	label: string
	active: Figure
	newUsers: Figure
	retained: Share
}>

/** A day is compared with the same weekday, since weekends differ; a week or month with the one before. */
const COMPARED_BACK = { day: 7, week: 1, month: 1 } as const satisfies Record<RetentionInterval, number>

/** The last whole bucket's numbers for the stat tiles; `null` when none has ended. */
export const lifecycleStats = (data: UsersLifecycleData, throughMs: number): LifecycleStats | null => {
	const whole = wholeBuckets(data, throughMs)
	const latest = whole[Num.decrement(whole.length)]
	if (latest === undefined) return null
	const earlier = whole[Num.subtract(Num.decrement(whole.length), COMPARED_BACK[data.interval])]
	return {
		label: bucketLabel(data.interval, dayStartMs(latest.bucket)),
		active: { value: activeIn(latest), previous: earlier === undefined ? null : activeIn(earlier) },
		newUsers: { value: latest.newUsers, previous: earlier?.newUsers ?? null },
		retained: {
			value: retainedShare(latest),
			previous: earlier === undefined ? null : retainedShare(earlier),
		},
	}
}

// --- engagement -----------------------------------------------------------------------------------

export type EngagementBand = Readonly<{
	key: string
	label: string
	users: number
	/** Of everyone active in the 28 days, 0..1. */
	share: number
}>

const BANDS: ReadonlyArray<Readonly<{ key: string; label: string; from: number; to: number }>> = [
	{ key: "1", label: "1 day", from: 1, to: 1 },
	{ key: "2-3", label: "2 to 3 days", from: 2, to: 3 },
	{ key: "4-7", label: "4 to 7 days", from: 4, to: 7 },
	{ key: "8-14", label: "8 to 14 days", from: 8, to: 14 },
	{ key: "15-21", label: "15 to 21 days", from: 15, to: 21 },
	{ key: "22-28", label: "22 to 28 days", from: 22, to: 28 },
]

/** The spread folded into six bands, lightest use first; every band is a row even when empty. */
export const engagementBands = (
	buckets: ReadonlyArray<UsersEngagementBucket>,
): ReadonlyArray<EngagementBand> => {
	const total = Arr.reduce(buckets, 0, (sum, bucket) => Num.sum(sum, bucket.users))
	return Arr.map(BANDS, (band) => {
		const users = Arr.reduce(buckets, 0, (sum, bucket) =>
			bucket.days >= band.from && bucket.days <= band.to ? Num.sum(sum, bucket.users) : sum,
		)
		return {
			key: band.key,
			label: band.label,
			users,
			share: total === 0 ? 0 : Num.divideUnsafe(users, total),
		}
	})
}

/** The days a typical active user showed up on, out of 28; `null` when nobody did. */
export const medianActiveDays = (buckets: ReadonlyArray<UsersEngagementBucket>): number | null => {
	const total = Arr.reduce(buckets, 0, (sum, bucket) => Num.sum(sum, bucket.users))
	if (total === 0) return null
	const sorted = Arr.sort(
		buckets,
		Order.mapInput(Order.Number, (bucket: UsersEngagementBucket) => bucket.days),
	)
	// The users at or under each bucket's day count: the median is the first to reach half.
	const reached = Arr.drop(
		Arr.scan(sorted, 0, (seen, bucket) => Num.sum(seen, bucket.users)),
		1,
	)
	return Option.getOrNull(
		Option.flatMap(
			Arr.findFirstIndex(reached, (seen) => seen >= Num.divideUnsafe(total, 2)),
			(index) => Option.map(Arr.get(sorted, index), (bucket) => bucket.days),
		),
	)
}

// --- retention ------------------------------------------------------------------------------------

/** The most periods the grid shows per interval; a wider window adds cohorts, not columns. */
export const RETENTION_PERIODS = { day: 14, week: 12, month: 12 } as const satisfies Record<
	RetentionInterval,
	number
>

const PERIOD_NOUN = { day: "Day", week: "Week", month: "Month" } as const satisfies Record<
	RetentionInterval,
	string
>

/** The first instant of the interval `n` after the one starting at `startMs`. */
export const intervalAfter = (interval: RetentionInterval, startMs: number, n: number): number => {
	switch (interval) {
		case "day":
			return Num.sum(startMs, Num.multiply(n, DAY_MS))
		case "week":
			return Num.sum(startMs, Num.multiply(Num.multiply(n, 7), DAY_MS))
		case "month": {
			const start = DateTime.toDateUtc(DateTime.makeUnsafe(startMs))
			return Date.UTC(start.getUTCFullYear(), Num.sum(start.getUTCMonth(), n), 1)
		}
	}
}

const cohortLabel = (interval: RetentionInterval, startMs: number): string =>
	interval === "month" ? monthLabel(startMs) : dayLabel(startMs)

export type RetentionGridData = Readonly<{
	headings: ReadonlyArray<string>
	/** The roll-up first, then one row per cohort, oldest first. */
	rows: ReadonlyArray<RetentionRow>
}>

/** How many periods the grid has columns for: the longest history any cohort holds, capped. */
const periodCount = (data: UsersRetentionData): number =>
	Num.ReducerMin.combine(
		RETENTION_PERIODS[data.interval],
		Arr.reduce(data.cohorts, 0, (max, cohort) => Num.ReducerMax.combine(max, cohort.retained.length)),
	)

/** One entry per period; `Arr.makeBy` alone returns one for a count of zero. */
const perPeriod = <A>(periods: number, entry: (index: number) => A): ReadonlyArray<A> =>
	periods === 0 ? [] : Arr.makeBy(periods, entry)

const cohortCells = (
	cohort: UsersRetentionCohort,
	interval: RetentionInterval,
	periods: number,
	throughMs: number,
): ReadonlyArray<RetentionCell | null> => {
	const startMs = dayStartMs(cohort.cohort)
	return perPeriod(periods, (index) => {
		const count = cohort.retained[index]
		if (count === undefined || cohort.size <= 0) return null
		// Period `index + 1` runs until the interval after it begins.
		const isPartial = !hasEnded(intervalAfter(interval, startMs, Num.sum(index, 2)), throughMs)
		return { rate: Num.divideUnsafe(count, cohort.size), count, isPartial }
	})
}

/** Each period over the cohorts that have finished it, weighted by size, so a big cohort counts more. */
const summaryCells = (
	rows: ReadonlyArray<Readonly<{ size: number; cells: ReadonlyArray<RetentionCell | null> }>>,
	periods: number,
): ReadonlyArray<RetentionCell | null> =>
	perPeriod(periods, (index) => {
		const finished = Arr.flatMap(rows, (row) => {
			const cell = row.cells[index]
			return cell === null || cell === undefined || cell.isPartial === true
				? []
				: [{ size: row.size, count: cell.count }]
		})
		const size = Arr.reduce(finished, 0, (sum, each) => Num.sum(sum, each.size))
		if (size === 0) return null
		const count = Arr.reduce(finished, 0, (sum, each) => Num.sum(sum, each.count))
		// The base is the finished cohorts alone, so the cell says so: the row's size holds them all.
		return { rate: Num.divideUnsafe(count, size), count, of: size }
	})

/** The grid's headings and rows; no rows when the window holds no cohort. */
export const retentionGrid = (data: UsersRetentionData, throughMs: number): RetentionGridData => {
	const periods = periodCount(data)
	const cohorts = Arr.map(
		Arr.filter(data.cohorts, (cohort) => cohort.size > 0),
		(cohort) => ({
			key: cohort.cohort,
			label: cohortLabel(data.interval, dayStartMs(cohort.cohort)),
			size: cohort.size,
			cells: cohortCells(cohort, data.interval, periods, throughMs),
		}),
	)
	const headings = perPeriod(periods, (index) => `${PERIOD_NOUN[data.interval]} ${Num.increment(index)}`)
	if (cohorts.length === 0) return { headings, rows: [] }
	const summary: RetentionRow = {
		key: "all",
		label: "All cohorts",
		size: Arr.reduce(cohorts, 0, (sum, cohort) => Num.sum(sum, cohort.size)),
		cells: summaryCells(cohorts, periods),
		isSummary: true,
	}
	return { headings, rows: [summary, ...cohorts] }
}
