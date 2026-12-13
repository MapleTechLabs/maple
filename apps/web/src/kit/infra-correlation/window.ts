import { trunc } from "@maple/math"
import {
	formatWarehouseDateTime,
	resolveRelativeRangeToWarehouse,
	snapRangeForCache,
} from "@maple/query-client"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { Number as Num, DateTime, Clock, Effect, Option } from "effect"
import type { TimeWindow } from "../../data/time-range"

const DEFAULT_PAD_MS = Num.multiply(15, 60_000)

const FALLBACK_PRESET = "30m"

/**
 * The window for a parseable anchor: 15 minutes either side, covering the span, snapped to a 15 s
 * grid before the request is sent.
 */
export const anchoredWindow = (anchor: string, spanDurationMs: number): Option.Option<TimeWindow> => {
	const anchorMs =
		Option.getOrUndefined(DateTime.make(normalizeTimestampInput(anchor)))?.epochMilliseconds ?? Number.NaN
	if (Number.isNaN(anchorMs)) return Option.none()
	return Option.some({
		startTime: snapTimestamp(formatWarehouseDateTime(Num.subtract(anchorMs, DEFAULT_PAD_MS))),
		endTime: snapTimestamp(
			formatWarehouseDateTime(Num.sum(trunc(Num.sum(anchorMs, spanDurationMs)), DEFAULT_PAD_MS)),
		),
	})
}

/** An unparseable anchor falls back to the last 30 minutes, snapped (it reads the clock). */
export const correlationWindow = (
	anchor: string,
	spanDurationMs: number,
	timeZone: string,
): Effect.Effect<TimeWindow> =>
	Option.match(anchoredWindow(anchor, spanDurationMs), {
		onSome: Effect.succeed,
		onNone: () =>
			Effect.map(Clock.currentTimeMillis, (nowMs) => {
				const range = resolveRelativeRangeToWarehouse(FALLBACK_PRESET, nowMs, timeZone)
				return range === null ? { startTime: "", endTime: "" } : snapRangeForCache(range)
			}),
	})
