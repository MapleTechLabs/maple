/**
 * Settling a turn whose relay object was evicted mid-turn.
 *
 * The turn keeps running in the chat session; only the fiber rendering it is lost. So the relay
 * checkpoints the platform messages it posted, and a later activation waits for the session to end
 * the turn and renders the final answer into those same messages once. No turn text is stored.
 */
import { driveChatTurn } from "@maple/chat-platform"
import {
	CHAT_EVENTS_PAGE_LIMIT,
	type ChatEvent,
	ChatSessionId,
	orgIdFromChatSessionId,
} from "@maple/domain/chat-session"
import { ChatConnectorId } from "@maple/primitives"
import { Number as Num, Clock, Effect, Option, Schema, Stream, Array as Arr } from "effect"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { sessionUnreachable } from "./events.ts"
import type { RelayPorts } from "./turn.ts"

const ChatTargetSchema = Schema.Struct({
	workspaceId: Schema.String,
	channelId: Schema.String,
	// `ChatTarget` allows an explicit `undefined`, and storage keeps it.
	threadId: Schema.optional(Schema.String),
})

export const RelayTurnCheckpoint = Schema.Struct({
	connector: ChatConnectorId,
	sessionId: ChatSessionId,
	turnMessageId: Schema.String,
	/** The cursor the turn was claimed at: its events are the ones after it. */
	cursor: Schema.Int,
	target: ChatTargetSchema,
	/** The platform messages posted for this turn, in order. */
	messages: Schema.Array(Schema.Struct({ target: ChatTargetSchema, messageId: Schema.String })),
	recordedAt: Schema.Int,
})
export type RelayTurnCheckpoint = typeof RelayTurnCheckpoint.Type

export const decodeRelayTurnCheckpoint = Schema.decodeUnknownOption(RelayTurnCheckpoint)

/** Past the session's `TURN_STALE_MS` (25 min) and the relay's timeout (27 min), so a handed-off turn still settles. */
const CHECKPOINT_TTL_MS = Num.multiply(Num.multiply(35, 60), 1000)

/** `"pending"`: the session is still running the turn, so the checkpoint waits for its next job. */
export type SettleOutcome = "pending" | "done"

/** Anything that goes wrong is logged once, the cause summarized, and the checkpoint dropped. */
export const settleRelayedTurn = Effect.fn("ChatBotRelay.settleTurn")(
	function* <R>(checkpoint: RelayTurnCheckpoint, ports: RelayPorts<R>) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.session_id": checkpoint.sessionId })
		const done: SettleOutcome = "done"
		const session = ports.chatSession(checkpoint.sessionId)
		const currentTimeMs = yield* Clock.currentTimeMillis
		const expired = Num.subtract(currentTimeMs, checkpoint.recordedAt) > CHECKPOINT_TTL_MS
		if (expired || session === undefined) return done
		const unreachable = sessionUnreachable(checkpoint.sessionId, "The chat session could not be read")
		const isThisTurnEnd = (event: ChatEvent): boolean =>
			event.type === "turn-end" &&
			event.task === undefined &&
			event.messageId === checkpoint.turnMessageId
		// Drain pages until this turn's `turn-end` lands or a partial page returns: `ChatSession.since`
		// caps each page at `CHAT_EVENTS_PAGE_LIMIT` events.
		const readSince = (
			cursor: number,
			acc: ReadonlyArray<ChatEvent>,
			pagesLeft: number,
		): Effect.Effect<ReadonlyArray<ChatEvent>, ReturnType<typeof unreachable>> =>
			pagesLeft <= 0
				? Effect.succeed(acc)
				: session.since(cursor).pipe(
						Effect.mapError(unreachable),
						Effect.flatMap((page) => {
							const next = [...acc, ...page]
							const last = page.at(-1)
							return page.length < CHAT_EVENTS_PAGE_LIMIT ||
								last === undefined ||
								last.seq <= cursor ||
								Arr.some(page, isThisTurnEnd)
								? Effect.succeed(next)
								: readSince(last.seq, next, Num.decrement(pagesLeft))
						}),
					)
		const events = yield* readSince(checkpoint.cursor, [], 200)
		// Ended when its own `turn-end` is in the log — `running()` alone would also wait out a newer
		// turn in the same session.
		const ended = Arr.some(events, isThisTurnEnd)
		if (!ended && (yield* session.running().pipe(Effect.mapError(unreachable)))) {
			const pending: SettleOutcome = "pending"
			return pending
		}
		// A session with nothing after the cursor is not the one that ran this turn.
		if (events.length === 0) {
			yield* Effect.logWarning("A relayed turn's session has no events to settle it from")
			return done
		}
		const workspace = yield* ports.resolveWorkspace(checkpoint.connector, checkpoint.target.workspaceId)
		// The answer belongs to the org that asked. A workspace since linked to another org, or whose
		// assistant was switched off, must not be sent it.
		if (
			Option.isNone(workspace) ||
			!workspace.value.assistantEnabled ||
			workspace.value.orgId !== orgIdFromChatSessionId(checkpoint.sessionId)
		)
			return done
		// The driver's own final render, into the messages already posted: surplus ones emptied, a
		// tail the answer outgrew them by posted.
		yield* driveChatTurn({
			events: Stream.fromIterable(events),
			messageId: checkpoint.turnMessageId,
			outbound: ports.outbound,
			target: checkpoint.target,
			context: {
				appBaseUrl: ports.appBaseUrl,
				sessionId: checkpoint.sessionId,
				chartImageUrl: (ref) => ports.chartImageUrl(workspace.value.orgId, ref),
			},
			posted: checkpoint.messages,
			onPosted: (messages) => ports.recordTurn({ ...checkpoint, messages }),
		})
		return done
	},
	(effect, checkpoint) =>
		Effect.catchCause(effect, (cause) =>
			Effect.logError("A relayed turn could not be settled").pipe(
				Effect.annotateLogs({
					"maple.chat.connector": checkpoint.connector,
					"error.type": summarizeCause(cause),
				}),
				Effect.as<SettleOutcome>("done"),
			),
		),
)
