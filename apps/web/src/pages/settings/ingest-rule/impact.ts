import type { V2IngestRule, V2IngestRuleStats } from "@maple/domain/http/v2"
import { formatNumber, formatStorageBytes, pluralize } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, DateTime, Option, Schema } from "effect"

// What a rule did, in words and per hour, from the gateway's per-rule counts.

export type RuleCounts = Pick<
	V2IngestRuleStats["rules"][number],
	"matched" | "dropped" | "dropped_bytes" | "redacted_values" | "parse_failed"
>

const HOUR_MS = 3_600_000

/** The UTC hour of a wire timestamp (ISO-8601 UTC, validated by the schema); `NaN` if unreadable. */
const hourOf = (timestamp: string): number =>
	Option.match(DateTime.make(timestamp), {
		onNone: () => Number.NaN,
		onSome: (time) => Math.floor(Num.divideUnsafe(DateTime.toEpochMillis(time), HOUR_MS)),
	})

export type Effect = "drop" | "redact" | "parse"

/**
 * What the rule did in the window: its current action's effect, unless only the other one was
 * counted (the rule changed action inside the window).
 */
export const effectKind = (action: V2IngestRule["action"], counts: RuleCounts): Effect => {
	// A parse rule's count is the logs it matched; it neither drops nor redacts.
	if (action.type === "parse") return "parse"
	const own: Effect = action.type === "drop" ? "drop" : "redact"
	const ownCount = own === "drop" ? counts.dropped : counts.redacted_values
	const otherCount = own === "drop" ? counts.redacted_values : counts.dropped
	return ownCount === 0 && otherCount > 0 ? (own === "drop" ? "redact" : "drop") : own
}

/** The counter behind an effect: records dropped, values redacted, or logs parsed. */
export const effectCount = (effect: Effect, counts: RuleCounts): number =>
	effect === "drop" ? counts.dropped : effect === "parse" ? counts.matched : counts.redacted_values

/** What an effect counts, for chart labels: "records dropped". */
export const EFFECT_UNITS = {
	drop: "records dropped",
	redact: "values redacted",
	parse: "logs parsed",
} as const satisfies Record<Effect, string>

/**
 * "1.2M dropped", "1.2M of 1.4M dropped" when the rule matched more than it dropped, or "340
 * values redacted". Matches above the drops are not "kept": the gateway credits a record several
 * drop rules match to the first that drops it.
 */
export const headline = (effect: Effect, counts: RuleCounts): string => {
	if (effect === "parse")
		return `${formatNumber(counts.matched)} ${pluralize(counts.matched, "log")} parsed`
	if (effect === "redact")
		return `${formatNumber(counts.redacted_values)} ${pluralize(counts.redacted_values, "value")} redacted`
	return counts.matched > counts.dropped
		? `${formatNumber(counts.dropped)} of ${formatNumber(counts.matched)} dropped`
		: `${formatNumber(counts.dropped)} dropped`
}

/** A failed step keeps the log and names itself in maple.parse.error. */
export const parseFailures = (counts: RuleCounts): string =>
	counts.parse_failed === 0
		? "No failed steps"
		: `${formatNumber(counts.parse_failed)} ${pluralize(counts.parse_failed, "log")} with a failed step`

/**
 * The line under the headline. Bytes are the dropped records' encoded size, which is not always
 * what metering discounts (a converted payload is metered by its original body).
 */
export const detail = (effect: Effect, counts: RuleCounts): string => {
	if (effect === "parse") return parseFailures(counts)
	// A rule that changed action inside the window names the other effect too.
	if (effect === "drop") {
		const bytes = `${formatStorageBytes(counts.dropped_bytes)} dropped`
		return counts.redacted_values > 0
			? `${bytes} · ${formatNumber(counts.redacted_values)} ${pluralize(counts.redacted_values, "value")} redacted`
			: bytes
	}
	const matched = `${formatNumber(counts.matched)} ${pluralize(counts.matched, "record")} matched`
	return counts.dropped > 0 ? `${matched} · ${formatNumber(counts.dropped)} dropped` : matched
}

/** Sums of `size` consecutive values: 168 hours as 28 six-hour bars. */
export const bucketed = (values: ReadonlyArray<number>, size: number): ReadonlyArray<number> =>
	Arr.map(Arr.chunksOf(values, size), (chunk) =>
		Arr.reduce(chunk, 0, (total, value) => Num.sum(total, value)),
	)

/** The UTC hour holding the last instant before an exclusive end. */
const lastHourOf = (timestamp: string): number =>
	Option.match(DateTime.make(timestamp), {
		onNone: () => Number.NaN,
		onSome: (time) => Math.floor(Num.divideUnsafe(Num.decrement(DateTime.toEpochMillis(time)), HOUR_MS)),
	})

/**
 * Whole UTC hours ending with the current one: the gateway counts per hour bucket, so a window
 * that starts mid-hour would leave out that hour's bucket entirely.
 */
export const hourWindow = (nowMs: number, hours: number) => {
	const endMs = Num.multiply(Num.increment(Math.floor(Num.divideUnsafe(nowMs, HOUR_MS))), HOUR_MS)
	return {
		start_time: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(endMs, Num.multiply(hours, HOUR_MS))),
		),
		end_time: DateTime.formatIso(DateTime.makeUnsafe(endMs)),
	}
}

/** One rule's `pick` per UTC hour over the last `hours` hours of the window, oldest first. */
export const hourlySeries = (
	stats: V2IngestRuleStats,
	id: string,
	hours: number,
	pick: (entry: V2IngestRuleStats["hourly"][number]) => number,
): ReadonlyArray<number> => {
	// The end is exclusive: an end on the hour leaves that hour out.
	const lastHour = lastHourOf(stats.end_time)
	const byHour = new Map(
		Arr.map(
			Arr.filter(stats.hourly, (entry) => entry.id === id),
			(entry) => [hourOf(entry.bucket), pick(entry)],
		),
	)
	return Arr.makeBy(
		hours,
		(index) => byHour.get(Num.sum(Num.increment(Num.subtract(lastHour, hours)), index)) ?? 0,
	)
}

export const ImpactWindow = Schema.Literals(["24h", "7d"])
export type ImpactWindow = typeof ImpactWindow.Type

export const IMPACT_HOURS = { "24h": 24, "7d": 168 } as const satisfies Record<ImpactWindow, number>

/** Hours per bar: one bar an hour for a day, six for a week, so a phone still shows bars. */
export const IMPACT_BAR_HOURS = { "24h": 1, "7d": 6 } as const satisfies Record<ImpactWindow, number>
