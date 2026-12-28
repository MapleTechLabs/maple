import * as Arr from "effect/Array"
import * as DateTime from "effect/DateTime"
import * as Num from "effect/Number"
import * as Option from "effect/Option"
import type { TimeRange } from "@maple/widgets/dashboard"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { pluralize } from "@maple/ui/lib/format"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { toEpochMs } from "@maple/ui/lib/time-format"

// The clock is passed in instead of read.

const MINUTE = 60_000

/** Largest first, each up to the largest count it reads well at. */
const UNITS = [
	{ unit: "week", ms: 604_800_000, most: 52 },
	{ unit: "day", ms: 86_400_000, most: 366 },
	{ unit: "hour", ms: 3_600_000, most: 72 },
	{ unit: "minute", ms: MINUTE, most: 90 },
] as const

/** "Last N units" in the largest unit the span fills, up to a minute of drift; none when none fits. */
const lastSpan = (diffMs: number): Option.Option<string> =>
	Option.map(
		Arr.findFirst(UNITS, ({ ms, most }) => {
			const count = Num.round(Num.divideUnsafe(diffMs, ms), 0)
			return (
				count > 0 && count <= most && Math.abs(Num.subtract(diffMs, Num.multiply(count, ms))) < MINUTE
			)
		}),
		({ unit, ms }) => {
			const count = Num.round(Num.divideUnsafe(diffMs, ms), 0)
			return `Last ${count} ${pluralize(count, unit)}`
		},
	)

const epochOf = (value: string): number | null => {
	const ms = toEpochMs(value)
	return Number.isNaN(ms) ? null : ms
}

/** An absolute window: "Last N units" when it ends now and fills whole units, else both ends in the zone. */
export const timeRangeDisplay = (
	startTime: string,
	endTime: string,
	timeZone: string,
	nowMs: number,
): string => {
	const start = epochOf(startTime)
	const end = epochOf(endTime)
	if (start === null || end === null) return `${startTime} - ${endTime}`
	const format = (epochMs: number) =>
		formatTimestampInTimezone(DateTime.toDateUtc(DateTime.makeUnsafe(epochMs)), {
			timeZone,
			style: "range",
		})
	const last =
		Math.abs(Num.subtract(end, nowMs)) < MINUTE ? lastSpan(Num.subtract(end, start)) : Option.none()
	return Option.getOrElse(last, () => `${format(start)} - ${format(end)}`)
}

/** How a widget's own window reads in its header chip. */
export const widgetTimeRangeLabel = (timeRange: TimeRange, timeZone: string, nowMs: number): string =>
	timeRange.type === "relative"
		? presetLabel(timeRange.value)
		: timeRangeDisplay(timeRange.startTime, timeRange.endTime, timeZone, nowMs)
