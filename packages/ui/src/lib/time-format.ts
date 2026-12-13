// Relative-time formatting — the single implementation.
//
// This module replaced fourteen independent relative-time formatters spread
// across web, local-ui and this package. They disagreed on wording ("now" vs
// "Just now" vs "0s ago"), on rounding (round vs floor), on how far the ladder
// went (most stopped at days), and — worst — on whether they normalized tz-less
// warehouse timestamps at all.
//
// The input-shape differences that motivated all those copies (ISO string vs
// `Date` vs epoch-ms) are handled by coercion here, not by flags: `TimeInput`
// absorbs all three, and the `*From` variants skip coercion for callers that
// already hold epoch-ms. Style variants ("3h ago" vs "3h") are separate exports
// rather than a `short` boolean, so a call site reads as what it renders.
//
// Import the `@maple/query-engine/datetime` leaf, never the package root — the
// root barrel pulls the drivers and would bloat every bundle that touches `cn`.

import { abs, ceil, floor as mathFloor } from "@maple/math"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"

import { EMPTY_VALUE } from "./empty-value"
import { Number as Num, DateTime as DT, String as Str } from "effect"

export type TimeInput = string | number | Date

/**
 * Coerce any supported instant to epoch milliseconds, treating tz-less warehouse
 * DateTime strings (`YYYY-MM-DD HH:MM:SS`) as UTC. Returns `NaN` when the input
 * can't be parsed — callers render their own placeholder.
 */
export function toEpochMs(input: TimeInput): number {
	if (typeof input === "number") return input
	if (input instanceof Date) return input.getTime()
	return parseWarehouseDateTime(input)
}

export type RelativeUnit = "s" | "m" | "h" | "d" | "mo" | "y"

export interface RelativeParts {
	readonly value: number
	readonly unit: RelativeUnit
	/** True when the instant is ahead of `nowMs` (clock skew, scheduled items). */
	readonly future: boolean
}

const MINUTE = 60
const HOUR = Num.multiply(MINUTE, 60)
const DAY = Num.multiply(HOUR, 24)
const MONTH = Num.multiply(DAY, 30)
const YEAR = Num.multiply(DAY, 365)

/**
 * Decompose the gap between `epochMs` and `nowMs` into a value + unit. Exposed so
 * callers can render their own wording (e.g. a `<time>` element with a full
 * tooltip) off the same ladder every formatter here uses.
 *
 * Floors rather than rounds: "59m ago" should not become "1h ago" until an hour
 * has actually passed.
 */
export function relativeParts(
	epochMs: number,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
): RelativeParts {
	const deltaMs = Num.subtract(nowMs, epochMs)
	const future = deltaMs < 0
	const seconds = mathFloor(Num.divideUnsafe(abs(deltaMs), 1000))

	if (seconds < MINUTE) return { value: seconds, unit: "s", future }
	if (seconds < HOUR) return { value: mathFloor(Num.divideUnsafe(seconds, MINUTE)), unit: "m", future }
	if (seconds < DAY) return { value: mathFloor(Num.divideUnsafe(seconds, HOUR)), unit: "h", future }
	if (seconds < MONTH) return { value: mathFloor(Num.divideUnsafe(seconds, DAY)), unit: "d", future }
	if (seconds < YEAR) return { value: mathFloor(Num.divideUnsafe(seconds, MONTH)), unit: "mo", future }
	return { value: mathFloor(Num.divideUnsafe(seconds, YEAR)), unit: "y", future }
}

// Pages read the clock once at load and server clocks run slightly ahead, so an event
// that just happened can land up to a couple of minutes "in the future".
const FUTURE_SKEW_TOLERANCE_MS = 120_000

const isJustNow = (epochMs: number, nowMs: number): boolean => {
	const deltaMs = Num.subtract(nowMs, epochMs)
	return deltaMs < 5_000 && deltaMs > -FUTURE_SKEW_TOLERANCE_MS
}

/** `"3h ago"` / `"in 3h"` / `"just now"`, from an epoch-ms instant. */
export function formatRelativeFrom(
	epochMs: number,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
): string {
	if (!Number.isFinite(epochMs)) return EMPTY_VALUE
	if (isJustNow(epochMs, nowMs)) return "just now"
	const { value, unit, future } = relativeParts(epochMs, nowMs)
	return future ? `in ${value}${unit}` : `${value}${unit} ago`
}

/** `"3h"` / `"now"`, from an epoch-ms instant. For dense table cells and chips. */
export function formatRelativeShortFrom(
	epochMs: number,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
): string {
	if (!Number.isFinite(epochMs)) return EMPTY_VALUE
	if (isJustNow(epochMs, nowMs)) return "now"
	const { value, unit } = relativeParts(epochMs, nowMs)
	return `${value}${unit}`
}

/** `"3h ago"` from an ISO string, warehouse DateTime, `Date`, or epoch-ms. */
export function formatRelativeTime(
	input: TimeInput,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
): string {
	return formatRelativeFrom(toEpochMs(input), nowMs)
}

/** `"3h"` from an ISO string, warehouse DateTime, `Date`, or epoch-ms. */
export function formatRelativeShort(
	input: TimeInput,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
): string {
	return formatRelativeShortFrom(toEpochMs(input), nowMs)
}

const RELATIVE_CUTOVER_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)

/**
 * Relative inside the last week, an absolute locale date beyond it. Past a few
 * days "23d ago" stops being easier to read than the date itself.
 */
export function formatRelativeTimeOrDate(
	input: TimeInput,
	nowMs: number = DT.nowUnsafe().epochMilliseconds,
	timeZone?: string,
	locale?: string,
): string {
	const epochMs = toEpochMs(input)
	if (!Number.isFinite(epochMs)) return EMPTY_VALUE
	if (Num.subtract(nowMs, epochMs) >= RELATIVE_CUTOVER_MS) {
		// The date branch is a wall-clock reading, so it takes the viewer's selected
		// zone where the page has one; the relative branch is zone-free.
		return DT.toDateUtc(DT.makeUnsafe(epochMs)).toLocaleDateString(locale, {
			timeZone,
			month: "short",
			day: "numeric",
			year: "numeric",
		})
	}
	return formatRelativeFrom(epochMs, nowMs)
}

const pad2 = (value: number) => Str.padStart(2, "0")(value.toString())

/**
 * Clock-style countdown for a remaining duration: `4:05`, `1:04:05`, or with
 * `fixedHours` always `01:04:05` (a pill that must not change width).
 */
export function formatCountdown(remainingMs: number, options: { fixedHours?: boolean } = {}): string {
	const total =
		Number.isFinite(remainingMs) && remainingMs > 0 ? ceil(Num.divideUnsafe(remainingMs, 1000)) : 0
	const hours = mathFloor(Num.divideUnsafe(total, 3600))
	const minutes = mathFloor(Num.divideUnsafe(Num.remainder(total, 3600), 60))
	const seconds = Num.remainder(total, 60)
	if (options.fixedHours) return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
	if (hours > 0) return `${hours}:${pad2(minutes)}:${pad2(seconds)}`
	return `${minutes}:${pad2(seconds)}`
}
