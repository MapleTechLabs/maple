import { countLabel } from "@maple/ui/lib/format"
import { spanFlagBits, spanFlagsHex } from "@maple/query-client"
import { Array as Arr, Option } from "effect"

// What a span's stored row says about how faithfully it was recorded: what the SDK dropped at
// its limits, and the OTLP span flags. `null` or absent is unknown and draws nothing.

/** The dropped counts of one span detail read. */
export interface SpanDroppedCounts {
	readonly droppedAttributesCount?: number | null | undefined
	readonly droppedEventsCount?: number | null | undefined
	readonly droppedLinksCount?: number | null | undefined
}

const listed = new Intl.ListFormat("en-GB", { type: "conjunction" })

const DROPPED_KINDS = [
	{ field: "droppedAttributesCount", singular: "attribute" },
	{ field: "droppedEventsCount", singular: "event" },
	{ field: "droppedLinksCount", singular: "link" },
] as const

/**
 * "3 attributes, 2 events and 1 link" for a span its SDK truncated. None when nothing was
 * dropped, and when nobody counted: an unknown count is never read as 0.
 */
export const droppedLabel = (counts: SpanDroppedCounts): Option.Option<string> => {
	const parts = Arr.flatMap(DROPPED_KINDS, ({ field, singular }) => {
		const count = counts[field] ?? 0
		return count > 0 ? [countLabel(count, singular)] : []
	})
	return parts.length === 0 ? Option.none() : Option.some(listed.format(parts))
}

export interface SpanFlagLabel {
	readonly id: "sampled" | "not-sampled" | "remote-parent"
	readonly text: string
	readonly title: string
}

/**
 * What a span's flags tell an operator. A value of 0 is an SDK that does not report flags, so it
 * says nothing. The random trace id bit and a parent known to be local are the norm and get no
 * label.
 */
export const spanFlagLabels = (flags: number | null | undefined): ReadonlyArray<SpanFlagLabel> => {
	const bits = spanFlagBits(flags)
	const sampled = Option.map(bits.sampled, (isSampled): SpanFlagLabel =>
		isSampled
			? {
					id: "sampled",
					text: "sampled",
					title: "The W3C sampled flag is set: services that follow the flag record their part of this trace",
				}
			: {
					id: "not-sampled",
					text: "not sampled",
					title: "The W3C sampled flag is clear: this span was recorded, and services that follow the flag may have left their part of the trace out",
				},
	)
	const remoteParent = Option.map(
		Option.filter(bits.parentIsRemote, (isRemote) => isRemote),
		(): SpanFlagLabel => ({
			id: "remote-parent",
			text: "remote parent",
			title: "The parent span ran in another process: the trace entered this service here",
		}),
	)
	return Arr.getSomes([sampled, remoteParent])
}

export { spanFlagsHex }
