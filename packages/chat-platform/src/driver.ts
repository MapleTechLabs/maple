/**
 * One agent turn, streamed onto a chat platform.
 *
 * The driver holds the whole turn in one message (or the few it has to be cut into) and keeps
 * rewriting it, rather than posting a line at a time: a channel is shared with people, and a turn
 * that arrives as forty messages is unreadable and unrateable. That makes the loop
 *
 *   fold the events → render the turn → cut it to the platform's budget → edit what is posted
 *
 * run on every change, throttled to the platform's edit interval, and once more at the end. The
 * fold is `@maple/domain`'s, so a reconnect that replays from an older cursor lands on the same
 * transcript, and a `turn-retry` that retracts text the reader already saw is simply the next
 * render.
 */
import { makeChatTranscript } from "@maple/domain/chat-transcript"
import type { ChatEvent, ChatTurnEndEvent } from "@maple/domain/chat-session"
import {
	Number as Num,
	Cause,
	Clock,
	Effect,
	Fiber,
	Ref,
	Schedule,
	Semaphore,
	Stream,
	Array as Arr,
	Option,
	Schema,
	String as Str,
} from "effect"
import type { ChatMessageRef, ChatOutbound, ChatOutboundError, ChatTarget, ChatWritePhase } from "./outbound"
import {
	renderChatMessage,
	splitBlocks,
	type ChatBlock,
	type ChatNoticeBlock,
	type ChatRenderContext,
} from "./render"

export interface ChatTurnDriverOptions<E, RE, RO> {
	/** The turn's events, from seq 0 or from the cursor taken before it started. */
	readonly events: Stream.Stream<ChatEvent, E, RE>
	/**
	 * The assistant message this turn writes — what `beginTurn` answered with.
	 *
	 * Named rather than discovered from the first `turn-start`, because a stream from seq 0 replays
	 * whole earlier turns: a driver watching for any `turn-start` would adopt an old message, and one
	 * watching for any `turn-end` would stop on an old turn's ending before this one had said a word.
	 */
	readonly messageId: string
	readonly outbound: ChatOutbound<RO>
	readonly target: ChatTarget
	readonly context: ChatRenderContext
	/** Messages an earlier run posted for this turn: edited in place, and no placeholder. */
	readonly posted?: ReadonlyArray<ChatMessageRef>
	/** Told every message posted so far, each time one is added — what `posted` comes from. */
	readonly onPosted?: (messages: ReadonlyArray<ChatMessageRef>) => Effect.Effect<void>
}

export const driveChatTurn = Effect.fn("ChatPlatform.driveChatTurn")(function* <E, RE, RO>(
	options: ChatTurnDriverOptions<E, RE, RO>,
) {
	const { context, messageId, outbound, target } = options
	yield* Effect.annotateCurrentSpan({
		"maple.chat.connector": outbound.connectorId,
		"maple.chat.session_id": context.sessionId,
		"maple.chat.message_id": messageId,
	})

	const transport = yield* outbound.transport
	const transcript = makeChatTranscript()
	const posted: Array<ChatMessageRef> = [...(options.posted ?? [])]
	const resumed = posted.length > 0
	/** What each posted message currently holds, so an unchanged one is not edited again. */
	const sent: Array<string> = []
	// One flush at a time: the throttle fiber and the final flush would otherwise race, and the
	// loser's edit would put a stale render back on a finished turn.
	const gate = yield* Semaphore.make(1)

	// Written by the stream fiber, read by the throttle fiber. `dirty` is cleared BEFORE the render,
	// so an event that lands during a post or an edit marks the turn dirty again, not swallowed.
	const turn = yield* Ref.make<TurnState>({
		ending: null,
		endReason: "unfinished",
		dirty: false,
		running: true,
	})

	/** `mayPost` false only edits what is posted: an interrupted driver must not grow the turn. */
	const render = (mayPost: boolean) =>
		gate.withPermit(
			Effect.gen(function* () {
				// Messages an earlier run posted already say more than a render of no events would.
				if (resumed && transcript.seq === 0) return
				const { ending, running } = yield* Ref.updateAndGet(turn, (state) => ({
					...state,
					dirty: false,
				}))
				const blocks: Array<ChatBlock> = Option.match(
					Arr.findFirst(transcript.messages, (candidate) => candidate.id === messageId),
					{
						onNone: () => [],
						onSome: (message) => [...renderChatMessage(message, context, running)],
					},
				)
				if (ending !== null) blocks.push(ending)
				// A finished turn must never be left under the placeholder: a model that stops after a
				// tool call without a closing word renders as nothing at all, and "Working on it…" would
				// then be the last thing the channel ever says about it.
				if (blocks.length === 0) blocks.push(running ? PENDING : NOTHING_SAID)

				const split = splitBlocks(blocks, outbound.limits.maxMessageChars)
				// Kept to the posted messages, an interrupted render puts its ending on the last of them.
				const cut = !mayPost && ending !== null && posted.length > 0 && split.length > posted.length
				const groups = cut
					? [
							...split.slice(0, Num.decrement(posted.length)),
							[...(split[Num.decrement(posted.length)] ?? NO_BLOCKS), ending],
						]
					: split
				const phase: ChatWritePhase = running ? "streaming" : "final"
				// Messages a flush posts extend `posted` as it goes; the count is fixed up front.
				yield* Effect.forEach(
					Array.from(
						{
							length: mayPost
								? Num.ReducerMax.combine(groups.length, posted.length)
								: posted.length,
						},
						(_, index) => index,
					),
					(index) =>
						Effect.gen(function* () {
							// A retraction can shrink a turn below a message it had already needed, so a surplus
							// message is emptied rather than left holding text the turn no longer says.
							const group = groups[index] ?? NO_BLOCKS
							const rendered = renderedKey(group)
							const existing = posted[index]
							if (existing === undefined) {
								const postedMessage = yield* transport.post(target, group, phase)
								posted.push(postedMessage)
								sent.push(rendered)
								// At least once: a run lost between the post and this report posts it again later.
								if (options.onPosted !== undefined) yield* options.onPosted([...posted])
								return
							}
							// Only what changed. A turn cut into three messages would otherwise spend three edits
							// per tick, almost all of them rewriting a message with what it already says, and a
							// platform's edit budget is per channel, not per message. A live message is the
							// exception at the end: it shows as still being written until its final write.
							if (sent[index] === rendered && (running || outbound.liveMessages !== true))
								return
							const write = transport
								.edit(existing, group, phase)
								.pipe(Effect.andThen(Effect.sync(() => void (sent[index] = rendered))))
							// Mid-turn, the next update makes up for an edit that may pass; nothing follows the last
							// write, so it is tried again. A post is neither: one that lost its answer would show twice.
							yield* running
								? write.pipe(
										Effect.catchIf(mayPass, (error) =>
											report("A turn's message could not be updated")(
												Cause.fail(error),
											),
										),
									)
								: mayPost
									? Effect.retry(write, FINAL_EDIT_RETRY)
									: write
						}),
					{ discard: true },
				)
			}),
		)
	const flush = render(true)

	const onEvent = Effect.fnUntraced(function* (event: ChatEvent) {
		const now = yield* Clock.currentTimeMillis
		transcript.add(event, now)
		// Sub-agent events carry a `task` ref and belong to a nested transcript; the turn they are
		// nested in is the one being driven.
		if (event.type !== "user-message" && event.task !== undefined) {
			return yield* Ref.update(turn, (state) => ({ ...state, dirty: true }))
		}
		if (event.type === "turn-end" && event.messageId === messageId) {
			const ending = turnEndNotice(event)
			return yield* Ref.update(turn, (state) => ({ ...state, ending, endReason: event.reason }))
		}
		yield* Ref.update(turn, (state) => ({ ...state, dirty: true }))
	})

	yield* Effect.forkChild(
		// Best effort by nature, so the failure is a debug line and not even its tag: nothing acts on
		// a missing typing indicator.
		(resumed ? Effect.void : transport.typing(target)).pipe(
			Effect.tapCause(() => Effect.logDebug("Typing could not be shown")),
			Effect.ignore,
		),
	)
	// The placeholder, before a single event: the platform should show the bot working on it rather
	// than saying nothing until the first token, or until the first throttle interval.
	yield* flush
	const throttled = yield* Effect.forkChild(
		Effect.repeat(
			// Nothing joins this fiber, so what ends its updates is logged here. The final flush still
			// runs, and still reports.
			Effect.flatMap(Ref.get(turn), (state) => (state.dirty ? flush : Effect.void)).pipe(
				Effect.tapCause(report("A turn's updates stopped")),
			),
			{ schedule: Schedule.spaced(outbound.limits.minEditInterval) },
		),
	)

	// `takeUntil` is inclusive, so THIS turn's `turn-end` reaches the fold and sets the closing
	// notice before the stream completes. An earlier turn's does not stop the stream.
	const endsThisTurn = (event: ChatEvent) =>
		event.type === "turn-end" && event.task === undefined && event.messageId === messageId
	// Whatever ended the turn, the last render is the finished message: the answer, and none of the
	// working. Set here rather than on `turn-end`, so a stream that died, and never reaches one,
	// settles the same way. Cleared only once the throttle fiber is gone, so no flush reads it half
	// way through a turn it has not finished.
	const finish = (mayPost: boolean) =>
		Effect.gen(function* () {
			yield* Fiber.interrupt(throttled)
			yield* Ref.update(turn, (state) => ({ ...state, running: false }))
			yield* render(mayPost)
			yield* Effect.annotateCurrentSpan({
				"maple.chat.turn.end_reason": (yield* Ref.get(turn)).endReason,
				"maple.chat.messages": posted.length,
			})
		})
	const endWith = (ending: ChatNoticeBlock, endReason: string) =>
		Ref.update(turn, (state) => (state.ending === null ? { ...state, ending, endReason } : state))
	const outcome = yield* Stream.runForEach(
		options.events.pipe(Stream.takeUntil(endsThisTurn)),
		onEvent,
	).pipe(
		// A stream that dies has no `turn-end` to close on, and the reader would be left looking at
		// the placeholder forever. Say so, flush, and then fail.
		Effect.tapError(() => endWith(DISCONNECTED, "disconnected")),
		// Interrupted (a caller's timeout): the message still leaves its streaming render, saying the
		// answer is not in yet. Best effort, since nothing is left to report a failure to.
		Effect.onInterrupt(() =>
			endWith(STOPPED_FOLLOWING, "interrupted").pipe(
				Effect.andThen(finish(false)),
				Effect.catchCause(report("A turn's final message could not be written")),
			),
		),
		Effect.exit,
	)
	yield* finish(true)
	return yield* outcome
})

/**
 * What failed, never what it carried.
 *
 * An outbound failure holds the request it failed on, and that request's body is the turn being
 * posted — so a rendered cause on this path writes a customer's conversation into a log line.
 */
const report = (message: string) => (cause: Cause.Cause<unknown>) =>
	Effect.logWarning(message).pipe(
		Effect.annotateLogs({
			"error.type": Arr.join(
				Arr.map(Cause.prettyErrors(cause), (error) => error.name),
				";",
			),
		}),
	)

/** A rate limit, no answer or a 5xx may pass; a refusal, such as a deleted message, answers the same again. */
const mayPass = (error: ChatOutboundError) =>
	error.reason === "rate_limited" || error.status === undefined || error.status >= 500

/** Three more tries over seven seconds. */
const FINAL_EDIT_RETRY = { while: mayPass, times: 3, schedule: Schedule.exponential("1 second") }

interface TurnState {
	readonly ending: ChatNoticeBlock | null
	/** How the turn closed, for the span: the one place a failed turn is more than a line of copy. */
	readonly endReason: string
	readonly dirty: boolean
	/** What the render is of: a turn in progress, or the message it settles as. */
	readonly running: boolean
}

const NO_BLOCKS: ReadonlyArray<ChatBlock> = []

/** A fingerprint of what a message should say; only compared with the previous flush's. */
const renderedKey: (group: ReadonlyArray<ChatBlock>) => string = Schema.encodeSync(
	Schema.fromJsonString(Schema.Unknown),
)

const PENDING: ChatNoticeBlock = { kind: "notice", tone: "pending", text: "Working on it…" }

/** A turn that ran to its end and wrote nothing to show for it. Rare, and never silent. */
const NOTHING_SAID: ChatNoticeBlock = {
	kind: "notice",
	tone: "info",
	text: "Finished without a reply.",
}

/** The render a turn is left with when its driver is stopped before the turn ends. */
const STOPPED_FOLLOWING: ChatNoticeBlock = {
	kind: "notice",
	tone: "info",
	text: "Still working on this. The full answer will replace this message when it is ready.",
}

const DISCONNECTED: ChatNoticeBlock = {
	kind: "notice",
	tone: "error",
	text: "Lost the connection to the agent — this answer stops here.",
}

/** How much of a failure's own message a channel is worth showing. */
const MAX_ERROR_CHARS = 200

/**
 * The line a turn that did not simply finish ends on.
 *
 * Neutral and short on purpose: the reader is in a channel, not in a log viewer, and the one thing
 * they need to know is whether the answer above them is complete.
 */
const turnEndNotice = (event: ChatTurnEndEvent): ChatNoticeBlock | null => {
	switch (event.reason) {
		case "stop":
			return null
		case "aborted":
			return { kind: "notice", tone: "info", text: "Stopped before finishing." }
		case "max-steps":
			return {
				kind: "notice",
				tone: "info",
				text: "Stopped at the step limit — a narrower question will get further.",
			}
		case "error":
			return {
				kind: "notice",
				tone: "error",
				text:
					event.error === undefined
						? "Failed before finishing."
						: `Failed: ${Str.slice(0, MAX_ERROR_CHARS)(event.error)}`,
			}
	}
}
