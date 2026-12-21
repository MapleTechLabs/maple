// Replay-only session record mutators, kept out of `session.ts` so the eager
// bundle does not ship replay chunk sequencing or halt/trigger helpers.
import { readRecord, takeCounter, writeRecord } from "./session"

/**
 * Take the next replay chunk sequence number of `sessionId`. Monotonic across
 * reloads (persisted on the session record), so a refresh continues the
 * sequence instead of restarting at 0 and overwriting the previous load's blobs.
 * Undefined when the session's counter is unknown: the chunk must be dropped.
 */
export function nextChunkSeq(sessionId: string): number | undefined {
	return takeCounter(sessionId, (counters) => ({
		value: counters.chunkSeq,
		next: { ...counters, chunkSeq: counters.chunkSeq + 1 },
	}))
}

/** Recording of `sessionId` stopped for good: later recorder starts of it do nothing. */
export function markReplayHalted(sessionId: string): void {
	const record = readRecord()
	if (!record || record.id !== sessionId || record.replayHalted) return
	writeRecord({ ...record, replayHalted: true })
}

export function isReplayHalted(sessionId: string): boolean {
	const record = readRecord()
	return record?.id === sessionId && record.replayHalted === true
}

/** An error made this buffered session a recorded one: later loads record it from the start. */
export function markReplayTriggered(sessionId: string): void {
	const record = readRecord()
	if (!record || record.id !== sessionId) return
	writeRecord({ ...record, replaySampled: true, replayTrigger: "error" })
}
