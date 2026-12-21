import { Number as Num, Option, Array as Arr } from "effect"
import type { ReplayPartitionWindow } from "./replay-window"
import { toEpochMs } from "@maple/ui/lib/time-format"

/**
 * Chunk-range planning for progressive replay playback.
 *
 * A session's rrweb payload can run to hundreds of megabytes, so the player
 * fetches it a range at a time rather than all at once. These helpers decide
 * *which* ranges and, just as importantly, keep those ranges stable so the
 * request cache can actually hit.
 */

/**
 * Upper bound on chunks per fetched range.
 *
 * A range can be shorter: `planRanges` closes one early when its payload would
 * exceed the server's byte budget. Must stay <= the server's
 * `max_chunks_per_request` (40); the manifest echoes the real cap so a mismatch
 * is detectable rather than silent.
 */
export const MAX_CHUNKS_PER_RANGE = 16

/**
 * Fallback byte budget for one range, used before the manifest reports the
 * server's own `max_bytes_per_request`. Matches the server default.
 *
 * This is a *payload* budget (the sum of the range's `byte_size`) and is
 * deliberately below the server's 8 MB encoded-response ceiling, which counts
 * the JSON-escaped row rather than the payload inside it. Budgeting to the
 * encoded ceiling made a full range fail that guard by construction: 413
 * `range_too_large`, `retry: never`, on exactly the recordings large enough to
 * be ranged.
 */
export const MAX_BYTES_PER_RANGE = 6_000_000

/**
 * Bytes to load before starting playback.
 *
 * Byte-driven, not count-driven: a chunk flushes at ~100 KB but may be up to
 * 4 MB (a full snapshot of a dense DOM), so "8 chunks" can mean 800 KB or 32 MB.
 */
export const INITIAL_WINDOW_BYTES = 2_000_000

/** One chunk's manifest entry: the subset of the v2 manifest the player needs. */
export interface ReplayChunkMeta {
	readonly chunk_seq: number
	readonly timestamp: string
	readonly duration_ms: number
	readonly event_count: number
	readonly byte_size: number
	readonly is_checkpoint: boolean
}

export interface ReplayRange {
	readonly fromChunkSeq: number
	readonly toChunkSeq: number
}

/**
 * Cut the session into the ranges playback will fetch.
 *
 * Two properties matter, and a fixed-size grid only delivers one of them:
 *
 * 1. **Every range fits the server's byte budget.** Chunk sizes vary by more
 *    than an order of magnitude: a flush is ~100 KB but a full DOM snapshot
 *    runs to several hundred KB or more, and real sessions carry 838 KB chunks.
 *    A fixed 16-chunk slot of those is ~13 MB, well past the budget, so
 *    the request comes back 413 and that stretch of the recording is unplayable.
 * 2. **Boundaries are stable**, because the request cache keys on the range. A
 *    range recomputed from the playhead would mint a new key every tick and
 *    nothing would ever be cached.
 *
 * Walking greedily from the first chunk gives both: the cut points depend only
 * on chunks at or before them, so a live session appending chunks extends the
 * plan without moving any boundary already in it.
 *
 * A single chunk always gets a range even if it alone exceeds the budget. The
 * SDK caps a chunk at 4 MB, so under a 6 MB budget that can't happen, but
 * emitting nothing would stall playback rather than fail it.
 */
export const planRanges = (
	chunks: ReadonlyArray<ReplayChunkMeta>,
	maxBytes: number = MAX_BYTES_PER_RANGE,
	maxChunks: number = MAX_CHUNKS_PER_RANGE,
): ReadonlyArray<ReplayRange> => {
	const ranges: Array<ReplayRange> = []
	let start: number | undefined
	let end = 0
	let bytes = 0
	let count = 0
	for (const chunk of chunks) {
		if (start !== undefined && (Num.sum(bytes, chunk.byte_size) > maxBytes || count >= maxChunks)) {
			ranges.push({ fromChunkSeq: start, toChunkSeq: end })
			start = undefined
			bytes = 0
			count = 0
		}
		if (start === undefined) start = chunk.chunk_seq
		end = chunk.chunk_seq
		bytes = Num.sum(bytes, chunk.byte_size)
		count = Num.increment(count)
	}
	if (start !== undefined) ranges.push({ fromChunkSeq: start, toChunkSeq: end })
	return ranges
}

/** Stable key for a range; must match `replayRangeInput`'s identity exactly. */
export const rangeKey = (range: ReplayRange) => `${range.fromChunkSeq}:${range.toChunkSeq}`

/** The request input for a range; every call site builds it here so a range maps to one cache key. */
export const replayRangeInput = (
	sessionId: string,
	window: ReplayPartitionWindow | undefined,
	range: ReplayRange,
) => ({
	sessionId,
	...window,
	fromChunkSeq: range.fromChunkSeq,
	toChunkSeq: range.toChunkSeq,
})

/**
 * Where a chunk sits on the playback timeline.
 *
 * `timestamp` is the ingest gateway's receipt time, so it trails the recording's
 * own clock by the upload latency, usually well inside one chunk's duration.
 * The exception is the chunk a page was flushing as it unloaded: the SDK sends
 * it from the next page load, so it is received a page load or more late (up to
 * ten minutes) and can be received after the chunk that follows it. Either way
 * it resolves a seek to a nearby *chunk*, which is all this is used for; the
 * exact offset comes from the chunk's rrweb events once loaded.
 *
 * Deliberately not a stored first-event timestamp: adding one meant a new
 * warehouse column, and a column the deployed cluster doesn't have yet fails
 * every read with schema drift (and every insert), so it would have broken all
 * replay until an out-of-band migration landed. Not worth sub-second precision
 * on a chunk picker.
 */
export const chunkStartMs = (chunk: ReplayChunkMeta): number => toEpochMs(chunk.timestamp)

/** Epoch-ms the recording starts at, or 0 for an empty manifest. */
export const manifestStartMs = (chunks: ReadonlyArray<ReplayChunkMeta>): number => {
	const first = chunks[0]
	return first === undefined ? 0 : chunkStartMs(first)
}

/**
 * Total playable length.
 *
 * Derived from the manifest rather than the player's `getMetaData()`, which
 * reads live context and would therefore *grow* as chunks stream in, so the
 * scrubber would stretch while you watched.
 */
export const manifestDurationMs = (chunks: ReadonlyArray<ReplayChunkMeta>): number => {
	const last = chunks[Num.decrement(chunks.length)]
	if (last === undefined) return 0
	const receiptSpan = Num.ReducerMax.combine(
		0,
		Num.subtract(Num.sum(chunkStartMs(last), last.duration_ms), manifestStartMs(chunks)),
	)
	// Buffered error-triggered replays upload multiple chunks in one batch, collapsing receipt gaps;
	// the total duration is at least the sum of each chunk's captured duration.
	const sumDuration = Arr.reduce(chunks, 0, (sum, chunk) =>
		Num.sum(sum, Num.ReducerMax.combine(0, chunk.duration_ms)),
	)
	return Num.ReducerMax.combine(receiptSpan, sumDuration)
}

/**
 * The chunk covering `offsetMs` into the recording.
 *
 * Returns the last chunk that starts at or before the target; falls back to the
 * first chunk for a target before the recording begins. The walk is in seq order
 * and stops at the first chunk received after the target, so where a deferred
 * unload chunk was received after its successor, a target between the two
 * receipts resolves to the chunk before both.
 */
export const chunkAtOffset = (
	chunks: ReadonlyArray<ReplayChunkMeta>,
	offsetMs: number,
): ReplayChunkMeta | undefined => {
	if (chunks.length === 0) return undefined
	const targetMs = Num.sum(manifestStartMs(chunks), offsetMs)
	let match = chunks[0]
	for (const chunk of chunks) {
		if (chunkStartMs(chunk) > targetMs) break
		match = chunk
	}
	return match
}

/**
 * The seek anchor for a target chunk: the nearest checkpoint at or before it.
 *
 * rrweb can only start from a full DOM snapshot, so seeking into an unloaded
 * region means loading from here, not from the target chunk, which on its own
 * is a stream of mutations against a DOM that was never built.
 *
 * Falls back to the first chunk when no checkpoint precedes the target, which
 * happens on sessions whose opening snapshot was dropped (see the over-cap
 * buffer path in the SDK recorder).
 */
export const checkpointAtOrBefore = (
	chunks: ReadonlyArray<ReplayChunkMeta>,
	chunkSeq: number,
): ReplayChunkMeta | undefined => {
	let anchor: ReplayChunkMeta | undefined
	for (const chunk of chunks) {
		if (chunk.chunk_seq > chunkSeq) break
		if (chunk.is_checkpoint) anchor = chunk
	}
	return anchor ?? chunks[0]
}

/**
 * Ranges to load for the opening frame: from the first checkpoint until the
 * byte budget is met.
 *
 * Starting at the first checkpoint rather than chunk 0 matters for sessions
 * whose first chunks are pre-snapshot noise: without a snapshot there is
 * nothing to render, so those bytes would buy a blank screen.
 */
export const initialRanges = (
	chunks: ReadonlyArray<ReplayChunkMeta>,
	plan: ReadonlyArray<ReplayRange>,
): ReadonlyArray<ReplayRange> => {
	if (!Arr.isReadonlyArrayNonEmpty(chunks)) return []
	const seed = Option.getOrElse(
		Arr.findFirst(chunks, (chunk) => chunk.is_checkpoint),
		() => Arr.headNonEmpty(chunks),
	)
	return rangesCovering(chunks, plan, seed.chunk_seq, INITIAL_WINDOW_BYTES)
}

/**
 * Planned ranges from the one containing `fromChunkSeq`, extended until
 * `byteBudget` is met.
 *
 * Always returns at least one range, so a chunk larger than the whole budget
 * still loads instead of stalling playback forever.
 */
export const rangesCovering = (
	chunks: ReadonlyArray<ReplayChunkMeta>,
	plan: ReadonlyArray<ReplayRange>,
	fromChunkSeq: number,
	byteBudget: number,
): ReadonlyArray<ReplayRange> => {
	const found = Arr.findFirstIndex(
		plan,
		(range) => fromChunkSeq >= range.fromChunkSeq && fromChunkSeq <= range.toChunkSeq,
	)
	if (Option.isNone(found)) return []
	const startIndex = found.value
	const bytesIn = (range: ReplayRange) =>
		Arr.reduce(chunks, 0, (sum, chunk) =>
			chunk.chunk_seq >= range.fromChunkSeq && chunk.chunk_seq <= range.toChunkSeq
				? Num.sum(sum, chunk.byte_size)
				: sum,
		)
	const ranges: Array<ReplayRange> = []
	let bytes = 0
	for (const range of plan.slice(startIndex)) {
		ranges.push(range)
		bytes = Num.sum(bytes, bytesIn(range))
		if (bytes >= byteBudget) break
	}
	return ranges
}
