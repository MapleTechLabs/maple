import { Array as Arr, Cause, Effect, Number as Num, Option } from "effect"
import { decodeChatEventPayload, type ChatMessage } from "@maple/domain/chat-session"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import type { ChatTranscript } from "@maple/domain/chat-transcript"
import { decodeHistorySnapshot, encodeHistorySnapshot, makeSeededTranscript } from "./transcript-snapshot"
import {
	ChatSessionError,
	EVENTS_PAGE_LIMIT,
	MAX_HISTORY_SNAPSHOT_BYTES,
	type ColumnRow,
	type EventRow,
	type HistorySnapshotRow,
} from "./chat-session-schema"

const snapshotEncoder = new TextEncoder()

/** Fold every event after `transcript.seq` in bounded pages so no query loads the whole log. */
export const foldPendingInto = (sql: SqlStorage, transcript: ChatTranscript): void => {
	let cursor = transcript.seq
	for (;;) {
		const rows = sql
			.exec<EventRow>(
				"SELECT seq, created_at, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
				cursor,
				EVENTS_PAGE_LIMIT,
			)
			.toArray()
		for (const row of rows) {
			transcript.add(decodeChatEventPayload(row.payload, row.seq), row.created_at)
		}
		const last = rows.at(-1)
		if (last === undefined || rows.length < EVENTS_PAGE_LIMIT) break
		cursor = last.seq
	}
}

export const snapshotMessage = (msg: ChatMessage): ChatMessage =>
	// @effect-diagnostics-next-line schemaClassObjectLiteral:off
	({
		...msg,
		toolCalls: Arr.map(msg.toolCalls, (call) =>
			call.task === undefined
				? // @effect-diagnostics-next-line schemaClassObjectLiteral:off
					{ ...call }
				: // @effect-diagnostics-next-line schemaClassObjectLiteral:off
					{
						...call,
						// @effect-diagnostics-next-line schemaClassObjectLiteral:off
						task: {
							...call.task,
							messages: Arr.map(call.task.messages, (sub) =>
								// @effect-diagnostics-next-line schemaClassObjectLiteral:off
								({
									...sub,
									toolCalls: Arr.map(sub.toolCalls, (subCall) =>
										// @effect-diagnostics-next-line schemaClassObjectLiteral:off
										({ ...subCall }),
									),
								}),
							),
						},
					},
		),
	})

/**
 * Activation-local folded transcript cache backed by the `history_snapshot` SQLite table.
 * Seeded from the persisted snapshot on cold load and kept warm across appends.
 */
export class ChatSessionTranscriptCache {
	/** Incremental folded transcript cached for this activation, seeded from `history_snapshot`. */
	private transcript: ChatTranscript | undefined

	/** Cached check for whether the `history_snapshot` table exists (backwards compat with older DBs). */
	private hasSnapshotTable: boolean | undefined

	/** Emit at most one warning per activation when snapshot persistence degrades to event replay. */
	private warnedOversizedSnapshot = false
	private warnedSnapshotWriteFailure = false

	constructor(private readonly sql: SqlStorage) {}

	reset(): void {
		this.transcript = undefined
		this.hasSnapshotTable = undefined
	}

	onAppend(encoded: string, seq: number, now: number): void {
		if (this.transcript === undefined || seq <= 0) return
		if (this.transcript.seq === Num.decrement(seq)) {
			this.transcript.add(decodeChatEventPayload(encoded, seq), now)
		} else {
			foldPendingInto(this.sql, this.transcript)
		}
	}

	private snapshotTablePresent(): boolean {
		if (this.hasSnapshotTable !== undefined) return this.hasSnapshotTable
		const rows = this.sql
			.exec<ColumnRow>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'history_snapshot'",
			)
			.toArray()
		this.hasSnapshotTable = rows.length > 0
		return this.hasSnapshotTable
	}

	/** Load the persisted snapshot if present and decodable, else start from seq 0. */
	private ensureTranscript(): ChatTranscript {
		if (this.transcript !== undefined) return this.transcript
		if (this.snapshotTablePresent()) {
			const row = this.sql
				.exec<HistorySnapshotRow>("SELECT last_seq, messages FROM history_snapshot WHERE id = 1")
				.toArray()[0]
			if (row !== undefined) {
				const decoded = decodeHistorySnapshot(row.messages)
				if (Option.isSome(decoded)) {
					this.transcript = makeSeededTranscript({
						messages: decoded.value,
						lastSeq: row.last_seq,
					})
					return this.transcript
				}
			}
		}
		this.transcript = makeSeededTranscript()
		return this.transcript
	}

	/** Persist the folded transcript up to its current seq for fast cold starts. Best-effort only. */
	persistHistorySnapshot(erased: boolean): void {
		if (erased || !this.snapshotTablePresent()) return
		Effect.runSync(
			Effect.try({
				try: () => {
					const transcript = this.ensureTranscript()
					foldPendingInto(this.sql, transcript)
					const encoded = encodeHistorySnapshot(transcript.messages)
					if (Option.isNone(encoded)) return { _tag: "skipped" as const }
					const bytes = snapshotEncoder.encode(encoded.value).byteLength
					if (bytes > MAX_HISTORY_SNAPSHOT_BYTES) {
						return { _tag: "oversized" as const, bytes, seq: transcript.seq }
					}
					this.sql.exec(
						"INSERT INTO history_snapshot (id, last_seq, messages) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET last_seq = excluded.last_seq, messages = excluded.messages",
						transcript.seq,
						encoded.value,
					)
					return { _tag: "written" as const }
				},
				catch: (cause) =>
					new ChatSessionError({ message: "Failed to persist history snapshot", cause }),
			}).pipe(
				Effect.flatMap((outcome) => {
					if (outcome._tag === "oversized" && !this.warnedOversizedSnapshot) {
						this.warnedOversizedSnapshot = true
						return Effect.logWarning(
							"Chat history snapshot skipped: transcript exceeds row size limit",
						).pipe(
							Effect.annotateLogs({
								bytes: outcome.bytes,
								maxBytes: MAX_HISTORY_SNAPSHOT_BYTES,
								seq: outcome.seq,
							}),
						)
					}
					return Effect.void
				}),
				// Best-effort cache: oversized rows or transient SQLite errors must never fail
				// `append()` notifications or `settleProposal()`; cold starts fold remaining events.
				Effect.catchCauseFilter(nonInterruptCause, (cause) => {
					if (this.warnedSnapshotWriteFailure) return Effect.void
					this.warnedSnapshotWriteFailure = true
					return Effect.logWarning("Chat history snapshot not written").pipe(
						Effect.annotateLogs({ cause: Cause.pretty(cause) }),
					)
				}),
			),
		)
	}

	/**
	 * Fold the event log into a transcript incrementally: seeded from the persisted snapshot on
	 * cold load and kept warm in memory across calls, reading only events after `transcript.seq`
	 * in bounded pages. Returns a detached snapshot so later events cannot mutate a caller's view.
	 */
	history(erased: boolean): ReadonlyArray<ChatMessage> {
		if (erased) return []
		const transcript = this.ensureTranscript()
		foldPendingInto(this.sql, transcript)
		return Arr.map(transcript.messages, snapshotMessage)
	}
}
