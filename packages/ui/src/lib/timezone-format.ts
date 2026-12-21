import { DateTime as DT, Option } from "effect"
import { warehouseDateTimeToIso } from "@maple/query-client"
import { EMPTY_VALUE } from "./format"
import { getBrowserTimeZone, isValidIanaTimeZone } from "./timezone"

type TimezoneFormatInput = string | number | Date

/**
 * Normalize a tz-less warehouse (Tinybird/ClickHouse) DateTime string to an
 * explicit-UTC ISO string. Delegates to the canonical shared helper so web,
 * mobile, and the API all agree on one normalization.
 */
export function normalizeTimestampInput(value: string): string {
	return warehouseDateTimeToIso(value)
}

function toValidDate(input: TimezoneFormatInput): Date | null {
	const normalized = typeof input === "string" ? normalizeTimestampInput(input) : input

	return Option.getOrNull(Option.map(DT.make(normalized), DT.toDateUtc))
}

function resolveTimeZone(timeZone: string): string {
	return isValidIanaTimeZone(timeZone) ? timeZone : getBrowserTimeZone()
}

const timestampFormatters = new Map<string, Intl.DateTimeFormat>()
const timeFormatters = new Map<string, Intl.DateTimeFormat>()
const compactTimeFormatters = new Map<string, Intl.DateTimeFormat>()

export function formatTimestampInTimezone(
	input: TimezoneFormatInput,
	options: {
		timeZone: string
		withMilliseconds?: boolean
		withYear?: boolean
		style?: "full" | "range"
		/** `full` only: a 24h clock (`h23`) where the reader's other times use one. */
		hourCycle?: "h12" | "h23"
	},
): string {
	const date = toValidDate(input)
	if (!date) return EMPTY_VALUE

	const tz = resolveTimeZone(options.timeZone)
	const style = options.style ?? "full"
	const key = `${tz}|${style}|${options.withMilliseconds ? "ms" : ""}|${options.withYear ? "y" : ""}|${options.hourCycle ?? ""}`
	let formatter = timestampFormatters.get(key)
	if (!formatter) {
		formatter =
			style === "range"
				? // `Sep 10, 14:05` — the time-range picker's label, where seconds are
					// noise and a 24h clock keeps the two ends the same width.
					new Intl.DateTimeFormat("en-US", {
						timeZone: tz,
						month: "short",
						day: "numeric",
						hour: "2-digit",
						minute: "2-digit",
						hourCycle: "h23",
					})
				: new Intl.DateTimeFormat("en-US", {
						timeZone: tz,
						// A timestamp inside the selected window reads without its year;
						// a first-seen months old needs one.
						year: options.withYear ? "numeric" : undefined,
						month: "short",
						day: "numeric",
						hour: "2-digit",
						minute: "2-digit",
						second: "2-digit",
						fractionalSecondDigits: options.withMilliseconds ? 3 : undefined,
						hourCycle: options.hourCycle,
					})
		timestampFormatters.set(key, formatter)
	}

	return formatter.format(date)
}

export function formatTimeInTimezone(
	input: TimezoneFormatInput,
	options: {
		timeZone: string
		withSeconds?: boolean
		/** A 24h clock (`h23`) where the time sits beside a 24h picker. */
		hourCycle?: "h12" | "h23"
	},
): string {
	const date = toValidDate(input)
	if (!date) return EMPTY_VALUE

	const tz = resolveTimeZone(options.timeZone)
	const key = `${tz}|${options.withSeconds ? "s" : ""}|${options.hourCycle ?? ""}`
	let formatter = timeFormatters.get(key)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hour: "2-digit",
			minute: "2-digit",
			second: options.withSeconds ? "2-digit" : undefined,
			hourCycle: options.hourCycle,
		})
		timeFormatters.set(key, formatter)
	}

	return formatter.format(date)
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>()

/** `14:21:58` — the transcript's clock gutter, where the millisecond
 *  `formatCompactTimeInTimezone` adds is noise down a thousand rows. */
export function formatClockInTimezone(input: TimezoneFormatInput, options: { timeZone: string }): string {
	const date = toValidDate(input)
	if (!date) return EMPTY_VALUE

	const tz = resolveTimeZone(options.timeZone)
	let formatter = clockFormatters.get(tz)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-GB", {
			timeZone: tz,
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
		})
		clockFormatters.set(tz, formatter)
	}

	return formatter.format(date)
}

export function formatCompactTimeInTimezone(
	input: TimezoneFormatInput,
	options: { timeZone: string },
): string {
	const date = toValidDate(input)
	if (!date) return EMPTY_VALUE

	const tz = resolveTimeZone(options.timeZone)
	let formatter = compactTimeFormatters.get(tz)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-GB", {
			timeZone: tz,
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			fractionalSecondDigits: 3,
			hour12: false,
		})
		compactTimeFormatters.set(tz, formatter)
	}

	return formatter.format(date)
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>()

/** `Oct 7, 2026`: a calendar date (created, joined, billed) in the user's timezone. */
export function formatDateInTimezone(
	input: TimezoneFormatInput,
	options: { timeZone: string; withYear?: boolean },
): string {
	const date = toValidDate(input)
	if (!date) return EMPTY_VALUE

	const tz = resolveTimeZone(options.timeZone)
	const withYear = options.withYear ?? true
	const key = `${tz}|${withYear ? "y" : ""}`
	let formatter = dateFormatters.get(key)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			year: withYear ? "numeric" : undefined,
			month: "short",
			day: "numeric",
		})
		dateFormatters.set(key, formatter)
	}

	return formatter.format(date)
}

/**
 * Human-readable bounds for a custom absolute range in `timeZone`.
 * Same-day bounds drop the repeated date (`Oct 1, 05:00 - 06:30`); cross-day bounds show both
 * (`Sep 30, 23:00 - Oct 1, 01:00`). Unparseable bounds fall back to their raw strings.
 */
export function formatTimeRangeInTimezone(
	start: TimezoneFormatInput,
	end: TimezoneFormatInput,
	options: { timeZone?: string | undefined } = {},
): string {
	const startDate = toValidDate(start)
	const endDate = toValidDate(end)
	if (!startDate || !endDate) {
		const rawStart = typeof start === "string" ? start : ""
		const rawEnd = typeof end === "string" ? end : ""
		return rawStart === "" && rawEnd === "" ? EMPTY_VALUE : `${rawStart} - ${rawEnd}`
	}
	const tz = resolveTimeZone(options.timeZone ?? "")
	const startLabel = formatTimestampInTimezone(startDate, { timeZone: tz, style: "range" })
	const sameDay =
		formatDateInTimezone(startDate, { timeZone: tz, withYear: true }) ===
		formatDateInTimezone(endDate, { timeZone: tz, withYear: true })
	const endLabel = sameDay
		? formatTimeInTimezone(endDate, { timeZone: tz, hourCycle: "h23" })
		: formatTimestampInTimezone(endDate, { timeZone: tz, style: "range" })
	return `${startLabel} - ${endLabel}`
}
