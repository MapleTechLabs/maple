import { TinybirdDateTime } from "@maple/domain/query-engine"
import { formatWarehouseDateTime, resolveTimeRangeWindow, WarehouseTimeInput } from "@maple/query-client"
import { Number as Num, Option, Schema, String as Str } from "effect"

export interface TimeRange {
	startTime: string
	endTime: string
}

const CACHE_SNAP_INTERVAL_S = 15

/**
 * Snap a Tinybird-format datetime string ("YYYY-MM-DD HH:mm:ss") to the
 * nearest floor of CACHE_SNAP_INTERVAL_S seconds for cache key deduplication.
 * Returns the original string unchanged if it doesn't match the format.
 */
export function snapTimestamp(value: string): string {
	if (value.length !== 19 || value[4] !== "-" || value[10] !== " ") return value
	const seconds = parseInt(Str.slice(17, 19)(value), 10)
	if (Number.isNaN(seconds)) return value
	const snapped = Num.subtract(seconds, Num.remainder(seconds, CACHE_SNAP_INTERVAL_S))
	return `${Str.slice(0, 17)(value)}${Str.padStart(2, "0")(snapped.toString())}`
}

export interface ResolveTimeRangeOptions {
	/** The zone day-aligned presets ("today", "7d") start their day in; omitted is `resolveTimeRangeWindow`'s default. */
	readonly timeZone?: string | undefined
	/** Floor the endpoint to the cache-key grid. Default `true`; `false` after an explicit refresh. */
	readonly snap?: boolean | undefined
}

const isWarehouseDateTime = Schema.is(TinybirdDateTime)
const decodeTimeInput = Schema.decodeUnknownOption(WarehouseTimeInput)

/** A URL bound in the warehouse shape: kept as written, an ISO timestamp converted, partials and junk none. */
const toWarehouseBound = (value: string): Option.Option<string> =>
	isWarehouseDateTime(value) ? Option.some(value) : decodeTimeInput(value)

/** Both URL bounds in the warehouse shape, or none when either is missing, partial or junk. */
export const explicitBounds = (
	startTime: string | undefined,
	endTime: string | undefined,
): Option.Option<TimeRange> =>
	startTime && endTime
		? Option.all({ startTime: toWarehouseBound(startTime), endTime: toWarehouseBound(endTime) })
		: Option.none()

/**
 * The effective window at `nowMs`: an explicit `startTime`/`endTime` pair in the warehouse shape
 * (an ISO pair converted; a partial or unparseable one ignored), otherwise
 * the `defaultRange` preset (falling back to 12h) resolved and snapped by `snapRangeForCache`.
 * The clock and zone are arguments so every caller (hook, loader, Command) resolves alike.
 */
export function resolveTimeRangeAt(
	nowMs: number,
	startTime: string | undefined,
	endTime: string | undefined,
	defaultRange: string,
	options: ResolveTimeRangeOptions,
): TimeRange {
	if (startTime && endTime) {
		const explicit = explicitBounds(startTime, endTime)
		if (Option.isSome(explicit)) {
			// Validate the wire shape first, then resolve the pair before losing
			// fractional precision from each bound independently.
			return resolveTimeRangeWindow({ type: "absolute", startTime, endTime }) ?? explicit.value
		}
	}
	const clock = { ...options, nowMs }
	return (
		resolveTimeRangeWindow({ type: "relative", value: defaultRange }, clock) ??
		resolveTimeRangeWindow({ type: "relative", value: "12h" }, clock) ?? {
			startTime: formatWarehouseDateTime(Num.subtract(nowMs, Num.multiply(12, 3_600_000))),
			endTime: formatWarehouseDateTime(nowMs),
		}
	)
}
