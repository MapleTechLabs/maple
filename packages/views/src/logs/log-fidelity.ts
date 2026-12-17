import { formatDuration } from "@maple/domain/format"
import { countLabel } from "@maple/ui/lib/format"
import { DateTime, Number as Num, Option, String as Str } from "effect"
import type { LogRecord } from "../kit/logs/log-row-view"

// What a log record says beyond its body: its OTel event name, when the pipeline first saw it and
// what its SDK left off. An absent field is unknown and draws nothing.

/** The attribute the event name column is computed from; a list row carries only this. */
export const EVENT_NAME_ATTRIBUTE = "event.name"

/** The record's event name, '' on an ordinary log. */
export const logEventName = (log: Pick<LogRecord, "eventName" | "logAttributes">): string =>
	log.eventName !== undefined && log.eventName !== ""
		? log.eventName
		: (log.logAttributes[EVENT_NAME_ATTRIBUTE] ?? "")

/** A `DateTime64` literal (or an ISO string) as whole milliseconds and the nanoseconds past the second. */
const instantOf = (timestamp: string): Option.Option<Readonly<{ secondMs: number; nanos: number }>> => {
	const [seconds, fraction = ""] = Str.split(".")(Str.replace("Z", "")(Str.replace(" ", "T")(timestamp)))
	const digits = Str.padEnd(9, "0")(Str.slice(0, 9)(fraction))
	return Option.map(
		Option.filter(DateTime.make(`${seconds}Z`), () => /^\d{9}$/.test(digits)),
		(second) => ({ secondMs: second.epochMilliseconds, nanos: Number(digits) }),
	)
}

export interface ObservedDelay {
	/** How long after the event the pipeline first saw it, in ms; negative when it was seen "before". */
	readonly delayMs: number
	readonly observedTimestamp: string
	/** "observed 1.20s later", or "observed 40.0ms earlier" where the clocks disagree. */
	readonly label: string
}

/**
 * The gap between when a record happened and when the pipeline first saw it. None where the
 * observed time is unknown, and where the two are equal: that is a record with no event time of
 * its own, or a source that stamps both alike, and the row does not say which.
 */
export const observedDelay = (
	log: Pick<LogRecord, "exactTimestamp" | "timestamp" | "observedTimestamp">,
): Option.Option<ObservedDelay> =>
	Option.gen(function* () {
		const observedTimestamp = yield* Option.fromUndefinedOr(log.observedTimestamp)
		const observed = yield* instantOf(observedTimestamp)
		const event = yield* instantOf(log.exactTimestamp === "" ? log.timestamp : log.exactTimestamp)
		const delayMs = Num.sum(
			Num.subtract(observed.secondMs, event.secondMs),
			Num.divideUnsafe(Num.subtract(observed.nanos, event.nanos), 1_000_000),
		)
		if (delayMs === 0) return yield* Option.none()
		return {
			delayMs,
			observedTimestamp,
			label: `observed ${formatDuration(Math.abs(delayMs))} ${delayMs > 0 ? "later" : "earlier"}`,
		}
	})

/** "3 attributes dropped" for a record its SDK truncated; none for 0 and for an unknown count. */
export const droppedAttributesLabel = (
	log: Pick<LogRecord, "droppedAttributesCount">,
): Option.Option<string> =>
	Option.map(
		Option.filter(Option.fromUndefinedOr(log.droppedAttributesCount), (count) => count > 0),
		(count) => `${countLabel(count, "attribute")} dropped`,
	)
