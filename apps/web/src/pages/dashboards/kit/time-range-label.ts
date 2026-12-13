import * as Num from "effect/Number"
import * as DateTime from "effect/DateTime"
import { abs } from "@maple/math"
import type { TimeRange } from "@maple/widgets/dashboard"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { pluralize } from "@maple/ui/lib/format"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { toEpochMs } from "@maple/ui/lib/time-format"

// The clock is passed in instead of read.

const MINUTE = 60_000
const lastSpan = (count: number, unit: string) => `Last ${count} ${pluralize(count, unit)}`

const epochOf = (value: string): number | null => {
	const ms = toEpochMs(value)
	return Number.isNaN(ms) ? null : ms
}

/** An absolute window: "Last N units" when it ends now, else both ends in the zone. */
export const timeRangeDisplay = (
	startTime: string,
	endTime: string,
	timeZone: string,
	nowMs: number,
): string => {
	const start = epochOf(startTime)
	const end = epochOf(endTime)
	if (start === null || end === null) return `${startTime} - ${endTime}`
	const diffMs = Num.subtract(end, start)
	if (abs(Num.subtract(end, nowMs)) < MINUTE) {
		const minutes = Num.round(Num.divideUnsafe(diffMs, MINUTE), 0)
		const hours = Num.round(Num.divideUnsafe(diffMs, Num.multiply(60, MINUTE)), 0)
		const days = Num.round(Num.divideUnsafe(diffMs, Num.multiply(Num.multiply(24, 60), MINUTE)), 0)
		const weeks = Num.round(
			Num.divideUnsafe(diffMs, Num.multiply(Num.multiply(Num.multiply(7, 24), 60), MINUTE)),
			0,
		)
		if (minutes < 60) return lastSpan(minutes, "minute")
		if (hours < 24) return lastSpan(hours, "hour")
		if (days < 7) return lastSpan(days, "day")
		if (weeks < 5) return lastSpan(weeks, "week")
		return lastSpan(Num.round(Num.divideUnsafe(days, 30), 0), "month")
	}
	const format = (epochMs: number) =>
		formatTimestampInTimezone(DateTime.toDateUtc(DateTime.makeUnsafe(epochMs)), {
			timeZone,
			style: "range",
		})
	return `${format(start)} - ${format(end)}`
}

/** How a widget's own window reads in its header chip. */
export const widgetTimeRangeLabel = (timeRange: TimeRange, timeZone: string, nowMs: number): string =>
	timeRange.type === "relative"
		? presetLabel(timeRange.value)
		: timeRangeDisplay(timeRange.startTime, timeRange.endTime, timeZone, nowMs)
