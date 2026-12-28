import {
	ChatHistoryResponse,
	type ChatEvent,
	ChatSendResponse,
	decodeChatEvent,
	endsChatStream,
} from "@maple/domain/chat-session"
import { apiBaseUrl } from "../../../platform/api-base-url"
import {
	Number as Num,
	Clock,
	Effect,
	Option,
	Ref,
	Schedule,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { MapleSyncHttpClient } from "../../../platform/api-clients"

// The chat transport: Maple's durable chat session at
// `/api/chat/sessions/<orgId>:inv-<investigation id>`. Raw routes, so plain requests with the session bearer.

export class ChatRequestError extends Schema.TaggedError<ChatRequestError>()(
	"@maple/web/chat/ChatRequestError",
	{
		message: Schema.String,
	},
) {}

/** A send the server refused because the conversation already has a turn in flight. */
export const TURN_IN_FLIGHT_MESSAGE =
	"This conversation already has a reply in progress. Wait for it to finish, or stop it first."

/** A failed turn whose event carries no reason. */
export const TURN_FAILED_MESSAGE = "The chat turn failed."

const sessionUrl = (sessionId: string, suffix: string): string =>
	`${apiBaseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}${suffix}`

const isChatRequestError = Schema.is(ChatRequestError)

/** A browser `TypeError` and friends surface as their own `message` text. */
const failWith =
	(message: string) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ChatRequestError, R> =>
		Effect.mapError(effect, (error) =>
			isChatRequestError(error) ? error : new ChatRequestError({ message }),
		)

/** How long a history load waits before its one retry of a `503`. */
export const HISTORY_RETRY_DELAY = "500 millis"

/** A `503` from the session: the object was busy or resetting, worth one more try. */
class ChatSessionUnavailable extends Schema.TaggedError<ChatSessionUnavailable>()(
	"@maple/web/chat/ChatSessionUnavailable",
	{ message: Schema.String },
) {}

/**
 * `GET .../history`: the durable transcript, its resume cursor, and whether a turn is running. A
 * `503` is retried once after a short pause; opening an investigation just as its object resets
 * should not land on an error.
 */
export const loadHistory = (sessionId: string) =>
	Effect.gen(function* () {
		const client = yield* MapleSyncHttpClient
		const response = yield* client.get(sessionUrl(sessionId, "/history"))
		if (response.status === 503)
			return yield* new ChatSessionUnavailable({ message: "Couldn't load chat history: 503" })
		if (response.status < 200 || response.status >= 300)
			return yield* new ChatRequestError({ message: `Couldn't load chat history: ${response.status}` })
		return yield* HttpClientResponse.schemaBodyJson(ChatHistoryResponse)(response)
	}).pipe(
		Effect.retry({
			while: (error) => error._tag === "@maple/web/chat/ChatSessionUnavailable",
			schedule: Schedule.spaced(HISTORY_RETRY_DELAY),
			times: 1,
		}),
		Effect.mapError((error) =>
			error._tag === "@maple/web/chat/ChatSessionUnavailable"
				? new ChatRequestError({ message: error.message })
				: error,
		),
		failWith("Couldn't load chat history."),
	)

/** How long a reload waits to learn how a missed turn ended. */
export const FAILURE_READ_TIMEOUT = "5 seconds"

/** The last turn's end among the events after `from`, up to `to`; a tail stops at each one. */
const lastTurnEnd = (
	sessionId: string,
	from: number,
	to: number,
): Effect.Effect<Option.Option<ChatEvent>, ChatRequestError, MapleSyncHttpClient> =>
	from >= to
		? Effect.succeedNone
		: tailEvents(sessionId, from).pipe(
				Stream.flatMap((output) =>
					output._tag === "Events"
						? Stream.fromIterable(output.events)
						: Stream.fail(new ChatRequestError({ message: output.message })),
				),
				Stream.takeUntil((event) => event.seq >= to),
				Stream.filter(endsChatStream),
				Stream.runHead,
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.succeedNone,
						onSome: (end) =>
							Effect.map(
								lastTurnEnd(sessionId, end.seq, to),
								Option.orElse(() => Option.some(end)),
							),
					}),
				),
			)

const NOTHING_MISSED = { failure: null, isCutShort: null }

/**
 * How the thread's last turn ended, when that was after `lastSeq`, the last event this device heard:
 * why it failed, and whether it stopped at the step limit. The saved thread does not say; the event log does. An unread log fails the
 * reload, so the reader can refresh rather than take a cut reply for a whole one.
 */
export const missedEnd = (sessionId: string, lastSeq: number | null, history: ChatHistoryResponse) =>
	history.running || lastSeq === null
		? Effect.succeed(NOTHING_MISSED)
		: lastTurnEnd(sessionId, lastSeq, history.cursor).pipe(
				Effect.timeoutOrElse({
					duration: FAILURE_READ_TIMEOUT,
					orElse: () => Effect.fail(new ChatRequestError({ message: "Lost connection to chat." })),
				}),
				Effect.map((read) => {
					const end = Option.getOrUndefined(read)
					if (end?.type !== "turn-end") return NOTHING_MISSED
					// A later reply settled the thread: how this one ended is no longer its state.
					const isSettledSince = Option.exists(
						Arr.last(history.messages),
						(last) => last.role === "assistant" && last.id !== end.messageId,
					)
					return {
						failure:
							isSettledSince || end.reason !== "error"
								? null
								: (end.error ?? TURN_FAILED_MESSAGE),
						isCutShort: !isSettledSince && end.reason === "max-steps",
					}
				}),
			)

/** `POST .../messages` with the (preamble-wrapped) text; `409` is a turn already in flight. */
export const postMessage = (sessionId: string, text: string) =>
	Effect.gen(function* () {
		const client = yield* MapleSyncHttpClient
		const request = HttpClientRequest.post(sessionUrl(sessionId, "/messages")).pipe(
			HttpClientRequest.bodyJsonUnsafe({ text }),
		)
		const response = yield* client.execute(request)
		if (response.status === 409) return yield* new ChatRequestError({ message: TURN_IN_FLIGHT_MESSAGE })
		if (response.status < 200 || response.status >= 300)
			return yield* new ChatRequestError({ message: `Couldn't send message: ${response.status}` })
		return yield* HttpClientResponse.schemaBodyJson(ChatSendResponse)(response)
	}).pipe(failWith("Couldn't send message."))

/** The session compares this assistant ID to its current claim before stopping a capture. */
export const abortTurn = (sessionId: string, messageId: string | null) =>
	Effect.gen(function* () {
		const client = yield* MapleSyncHttpClient
		const path = messageId === null ? "/abort" : `/abort?messageId=${encodeURIComponent(messageId)}`
		const response = yield* client.execute(HttpClientRequest.post(sessionUrl(sessionId, path)))
		if (response.status === 403)
			return yield* new ChatRequestError({ message: "You don't have permission to stop this turn." })
		if (response.status === 409)
			return yield* new ChatRequestError({ message: "The active turn changed. No stop was applied." })
		if (response.status < 200 || response.status >= 300)
			return yield* new ChatRequestError({ message: "Couldn't stop this turn." })
	}).pipe(failWith("Couldn't stop this turn."))

/** Consecutive-failure budget for a dropped events stream before it surfaces an error. */
const MAX_STREAM_RETRIES = 3
/** An empty close sooner than this is the server refusing; a later one is an idle connection recycled. */
const QUICK_CLOSE_MS = 5_000

/** One SSE frame's `data:` lines joined (a payload may span several), or `None`. */
const frameData = (frame: string): Option.Option<string> => {
	const data = Arr.join(
		Arr.map(
			Arr.filter(Str.split("\n")(frame), (line) => Str.startsWith("data:")(line)),
			(line) => Str.trimStart(Str.slice(5)(line)),
		),
		"\n",
	)
	return data === "" ? Option.none() : Option.some(data)
}

/** What the tail reports: a batch of events (one network read), the turn's end, or a failure. */
export type TailOutput =
	| { readonly _tag: "Events"; readonly events: ReadonlyArray<ChatEvent> }
	| { readonly _tag: "Failed"; readonly message: string }

/**
 * `GET .../events?cursor=`, read as SSE frames until the top-level `turn-end`. A clean EOF without
 * one is the server recycling the connection: it reconnects from the last seq, at once if it
 * delivered events. A dropped or empty connection retries with a 300 ms × n backoff,
 * `MAX_STREAM_RETRIES` times in a row.
 */
export const tailEvents = (
	sessionId: string,
	cursor: number,
): Stream.Stream<TailOutput, never, MapleSyncHttpClient> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const seq = yield* Ref.make(cursor)
			const ended = yield* Ref.make(false)
			const retry = (
				failures: number,
				message: string,
			): Stream.Stream<TailOutput, never, MapleSyncHttpClient> =>
				Num.increment(failures) > MAX_STREAM_RETRIES
					? Stream.succeed<TailOutput>({ _tag: "Failed", message })
					: Stream.unwrap(
							Effect.as(
								Effect.sleep(Num.multiply(300, Num.increment(failures))),
								connection(Num.increment(failures)),
							),
						)
			const connection = (failures: number): Stream.Stream<TailOutput, never, MapleSyncHttpClient> =>
				Stream.unwrap(
					// When the response arrived; a close before it counts as quick.
					Effect.map(
						Effect.all([Ref.get(seq), Ref.make(Number.POSITIVE_INFINITY)]),
						([from, openedAt]) => attempt(from, failures, openedAt),
					),
				)
			const attempt = (
				from: number,
				failures: number,
				openedAt: Ref.Ref<number>,
			): Stream.Stream<TailOutput, never, MapleSyncHttpClient> =>
				Stream.unwrap(
					Effect.gen(function* () {
						const client = yield* MapleSyncHttpClient
						const response = yield* client.get(sessionUrl(sessionId, `/events?cursor=${from}`))
						if (response.status < 200 || response.status >= 300)
							return yield* new ChatRequestError({
								message: `Chat stream request failed: ${response.status}`,
							})
						const nowMs = yield* Clock.currentTimeMillis
						yield* Ref.set(openedAt, nowMs)
						return response.stream.pipe(
							Stream.decodeText(),
							Stream.mapAccum(
								() => "",
								(buffer, chunk) => {
									const frames = Str.split("\n\n")(`${buffer}${chunk}`)
									const rest = frames.pop() ?? ""
									return [rest, [frames]] as const
								},
							),
							Stream.map((frames) =>
								Arr.flatMap(frames, (frame) =>
									Option.toArray(
										Option.flatMap(frameData(frame), (data) =>
											Option.fromNullishOr(decodeChatEvent(data)),
										),
									),
								),
							),
							Stream.filter((events) => events.length > 0),
							Stream.mapEffect((events) => {
								const endIndex = Arr.findFirstIndex(events, endsChatStream)
								const kept = Option.match(endIndex, {
									onNone: () => events,
									onSome: (end) => events.slice(0, Num.increment(end)),
								})
								const last = kept[Num.decrement(kept.length)]
								return Effect.as(
									Effect.andThen(
										last === undefined ? Effect.void : Ref.set(seq, last.seq),
										Option.isNone(endIndex) ? Effect.void : Ref.set(ended, true),
									),
									kept,
								)
							}),
							Stream.takeUntil(isEndBatch),
							Stream.map((events): TailOutput => ({ _tag: "Events", events })),
						)
					}),
				).pipe(
					// A quick clean close that delivered nothing counts as a failure, so it cannot hot-loop.
					Stream.concat(
						Stream.unwrap(
							Effect.gen(function* () {
								if (yield* Ref.get(ended)) return Stream.empty
								const delivered = (yield* Ref.get(seq)) !== from
								const currentTimeMs = yield* Clock.currentTimeMillis
								const openedAtMs = yield* Ref.get(openedAt)
								const lived = Num.subtract(currentTimeMs, openedAtMs)
								return delivered || lived >= QUICK_CLOSE_MS
									? connection(0)
									: retry(failures, "Lost connection to chat.")
							}),
						),
					),
					Stream.catch((error) =>
						retry(
							failures,
							isChatRequestError(error) ? error.message : "Lost connection to chat.",
						),
					),
				)
			return connection(0)
		}),
	)

const isEndBatch = (events: ReadonlyArray<ChatEvent>): boolean => Arr.some(events, endsChatStream)
