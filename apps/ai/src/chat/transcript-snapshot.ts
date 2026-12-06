/**
 * Persisted `ChatMessage[]` snapshot codec and seeded transcript helper used by `ChatSession`
 * to avoid replaying the entire `events` table on every `history()` call.
 *
 * Startup-CPU note: imported by `ChatSession.ts`, so this module must depend ONLY on `effect`,
 * `@maple/domain/chat-session`, and `@maple/domain/chat-transcript` (never backend/service graphs).
 */
import { ChatMessage } from "@maple/domain/chat-session"
import {
	makeChatTranscript,
	type ChatTranscript,
	type ChatTranscriptSeed,
} from "@maple/domain/chat-transcript"
import { type Option, Schema } from "effect"

/**
 * Restore a `ChatTranscript` from a persisted snapshot (`messages` folded through `lastSeq`),
 * or start empty when `initial` is omitted. Delegates directly to `makeChatTranscript` so
 * live folds and snapshot resumes share one implementation.
 */
export const makeSeededTranscript = (initial?: ChatTranscriptSeed): ChatTranscript =>
	makeChatTranscript(initial)

let snapshotCodec:
	| {
			readonly encode: (messages: ReadonlyArray<ChatMessage>) => Option.Option<string>
			readonly decode: (raw: string) => Option.Option<ReadonlyArray<ChatMessage>>
	  }
	| undefined

const getSnapshotCodec = () => {
	if (snapshotCodec === undefined) {
		// `transcript.messages` holds plain `Draft` objects (matching `makeChatTranscript`), not
		// `ChatMessage` class instances, so serialize via `Schema.Unknown` and validate on decode
		// through `Schema.Array(ChatMessage)`.
		const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
		const decodeMessages = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ChatMessage)))
		snapshotCodec = {
			encode: (messages) => encodeJson(messages),
			decode: decodeMessages,
		}
	}
	return snapshotCodec
}

export const encodeHistorySnapshot = (messages: ReadonlyArray<ChatMessage>): Option.Option<string> =>
	getSnapshotCodec().encode(messages)

export const decodeHistorySnapshot = (raw: string): Option.Option<ReadonlyArray<ChatMessage>> =>
	getSnapshotCodec().decode(raw)
