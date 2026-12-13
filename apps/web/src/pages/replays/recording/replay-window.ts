import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { MAX_SESSION_MS } from "@maple/domain/query-engine"
import { Number as Num, Option, Schema } from "effect"

// The warehouse-coupled half of the replay format: the partition window and the SDK's markers.

export interface ReplayPartitionWindow {
	readonly windowStart: string
	readonly windowEnd: string
}

const WINDOW_MARGIN_MS = Num.multiply(Num.multiply(60, 60), 1000)

const epochOf = (warehouseTime: string): Option.Option<number> =>
	Option.liftPredicate(parseWarehouseDateTime(warehouseTime), Number.isFinite)

/** The session's span plus slack, from the `t` hint. */
export const replayPartitionWindow = (
	startHint: string | undefined,
	endHint?: string,
): ReplayPartitionWindow | undefined => {
	if (startHint === undefined || startHint === "") return undefined
	return Option.match(epochOf(startHint), {
		onNone: () => undefined,
		onSome: (startMs) => {
			const endMs = endHint === undefined || endHint === "" ? Option.none<number>() : epochOf(endHint)
			const upperMs = Option.match(endMs, {
				onNone: () => Num.sum(startMs, MAX_SESSION_MS),
				onSome: (end) => Num.sum(end, WINDOW_MARGIN_MS),
			})
			return {
				windowStart: formatWarehouseDateTime(Num.subtract(startMs, WINDOW_MARGIN_MS)),
				windowEnd: formatWarehouseDateTime(upperMs),
			}
		},
	})
}

const decodeAttributes = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

/** A string-valued resource attribute; anything else reads as absent. */
const attributeOf = (resourceAttributes: string | null | undefined, key: string): string | undefined =>
	resourceAttributes === null || resourceAttributes === undefined || resourceAttributes === ""
		? undefined
		: Option.match(decodeAttributes(resourceAttributes), {
				onNone: () => undefined,
				onSome: (parsed) => {
					const value = parsed[key]
					return typeof value === "string" ? value : undefined
				},
			})

/** The SDK's `maple.session.recorded`, or undefined when unknown. */
export const recordedMarker = (resourceAttributes: string | null | undefined): boolean | undefined => {
	const marker = attributeOf(resourceAttributes, "maple.session.recorded")
	return marker === "true" ? true : marker === "false" ? false : undefined
}

/**
 * Whether the visitor is new, returning, or unknown: a cookieless visitor's id changes
 * daily, so its history cannot be told (`maple.visitor.mode` on the metadata row).
 */
export const visitorHistory = (
	resourceAttributes: string | null | undefined,
	visitorIsNew: boolean,
): "New" | "Returning" | "Unknown, cookieless" =>
	attributeOf(resourceAttributes, "maple.visitor.mode") === "cookieless"
		? "Unknown, cookieless"
		: visitorIsNew
			? "New"
			: "Returning"

export type ReplayFormat = "rrweb" | "video"

/** Which engine plays the session; unknown falls back to rrweb. */
export const replayFormat = (resourceAttributes: string | null | undefined): ReplayFormat =>
	attributeOf(resourceAttributes, "maple.session.replay_format") === "video" ? "video" : "rrweb"
