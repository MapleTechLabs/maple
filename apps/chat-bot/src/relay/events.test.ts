/**
 * The session's frames, as this Worker reads them.
 *
 * Separate from the relay's own test because the failure modes here are the transport's: a payload
 * split across two chunks, a frame carrying something this build does not understand, and a
 * session that cannot be subscribed to at all.
 */
import { floor } from "@maple/math"
import { describe, expect, it } from "@effect/vitest"
import {
	decodeChatEventPayload,
	encodeChatEventPayload,
	makeChatSessionId,
	type ChatEvent,
	type ChatEventInput,
} from "@maple/domain/chat-session"
import {
	type ChatSessionClient,
	type ChatSessionStub,
	chatSessionClientFromStub,
} from "@maple/domain/chat-session-stub"
import { Number as Num, Effect, Fiber, Stream, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { chatTurnEvents, ChatSessionUnreachable } from "./events.ts"

const SESSION_ID = makeChatSessionId("org_1", "bot-testchat-c1")

const event = (seq: number, input: ChatEventInput): ChatEvent =>
	decodeChatEventPayload(encodeChatEventPayload(input), seq)

/** Bytes in two chunks, cut mid-frame, so the decoder's buffer is exercised rather than assumed. */
const frames = (payload: string): ReadableStream<Uint8Array> => {
	const bytes = new TextEncoder().encode(payload)
	const cut = floor(bytes.length / 2)
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.slice(0, cut))
			controller.enqueue(bytes.slice(cut))
			controller.close()
		},
	})
}

/** What the session writes: one frame per event, behind the `retry:` hint it opens with. */
const sse = (events: ReadonlyArray<ChatEvent>): ReadableStream<Uint8Array> =>
	frames(
		"retry: 1000\n\n" +
			Arr.join(
				Arr.map(events, (next) => `id: ${next.seq}\ndata: ${JSON.stringify(next)}\n\n`),
				"",
			),
	)

const promiseStub = (connections: ReadonlyArray<ReadonlyArray<ChatEvent>>): ChatSessionStub => {
	let opened = 0
	return {
		cursor: () => Promise.resolve(0),
		running: () => Promise.resolve(false),
		history: () => Promise.resolve([]),
		since: () => Promise.resolve([]),
		append: () => Promise.resolve(0),
		holdsTurn: () => Promise.resolve(false),
		endTurn: () => Promise.resolve(),
		abort: () => Promise.resolve(),
		erase: () => Promise.resolve(false),
		beginTurn: () => Promise.resolve(undefined),
		settleProposal: () => Promise.resolve("unknown"),
		subscribe: () =>
			Promise.resolve(sse(connections[Num.ReducerMin.combine(opened++, connections.length - 1)] ?? [])),
	}
}

const stub = (connections: ReadonlyArray<ReadonlyArray<ChatEvent>>): ChatSessionClient =>
	chatSessionClientFromStub(promiseStub(connections))

describe("chatTurnEvents", () => {
	it.effect("decodes the frames of one connection", () =>
		Effect.gen(function* () {
			const events = yield* Stream.runCollect(
				chatTurnEvents(
					stub([
						[
							event(1, { type: "turn-start", messageId: "a1" }),
							event(2, { type: "text-delta", messageId: "a1", text: "hi" }),
							event(3, { type: "turn-end", messageId: "a1", reason: "stop" }),
						],
					]),
					SESSION_ID,
					0,
				).pipe(Stream.takeUntil((next) => next.type === "turn-end")),
			)

			expect(Arr.map(events, (next) => next.seq)).toEqual([1, 2, 3])
		}),
	)

	it.effect("skips a frame it cannot read rather than ending the turn on it", () =>
		Effect.gen(function* () {
			// What a session one deploy ahead of this Worker sends: an event whose shape this build
			// has never seen. Ending the stream on it would cut the answer off mid-turn.
			const unknown = `id: 1\ndata: {"seq":1,"type":"turn-whatever","messageId":"a1"}\n\n`
			const ending = event(2, { type: "turn-end", messageId: "a1", reason: "stop" })
			const session: ChatSessionStub = {
				...promiseStub([[]]),
				subscribe: () =>
					Promise.resolve(frames(`${unknown}id: 2\ndata: ${JSON.stringify(ending)}\n\n`)),
			}

			const events = yield* Stream.runCollect(
				chatTurnEvents(chatSessionClientFromStub(session), SESSION_ID, 0).pipe(
					Stream.takeUntil((next) => next.type === "turn-end"),
				),
			)

			expect(Arr.map(events, (next) => next.seq)).toEqual([2])
		}),
	)

	it.effect("reconnects after a connection that dropped part-way through", () =>
		Effect.gen(function* () {
			const ending = event(3, { type: "turn-end", messageId: "a1", reason: "stop" })
			let opened = 0
			const cursors: Array<number> = []
			const session: ChatSessionStub = {
				...promiseStub([[]]),
				subscribe: (cursor) => {
					cursors.push(cursor)
					return Promise.resolve(
						opened++ === 0
							? // The session went away mid-stream: one event, then a read error.
								new ReadableStream<Uint8Array>({
									start(controller) {
										controller.enqueue(
											new TextEncoder().encode(
												`id: 2\ndata: ${JSON.stringify(event(2, { type: "turn-start", messageId: "a1" }))}\n\n`,
											),
										)
										controller.error(new Error("the connection dropped"))
									},
								})
							: sse([ending]),
					)
				},
			}

			const collecting = yield* Effect.forkChild(
				Stream.runCollect(
					chatTurnEvents(chatSessionClientFromStub(session), SESSION_ID, 0).pipe(
						Stream.takeUntil((next) => next.type === "turn-end"),
					),
				),
			)
			// A connection that carried nothing is reopened a second later rather than immediately.
			yield* TestClock.adjust("2 seconds")
			const events = yield* Fiber.join(collecting)

			// The turn was still running, so the answer continues on the next connection rather than
			// ending on a dropped socket.
			expect(Arr.map(events, (next) => next.seq)).toEqual([3])
			// Nothing is lost: an event the dropped connection never finished delivering did not move
			// the cursor, so the connection that follows asks for it again.
			expect(cursors).toEqual([0, 0])
		}),
	)

	it.effect("reports a session it cannot subscribe to, so the turn can say so", () =>
		Effect.gen(function* () {
			const session: ChatSessionStub = {
				...promiseStub([[]]),
				subscribe: () => Promise.reject(new Error("no such object")),
			}

			const error = yield* Effect.flip(
				Stream.runCollect(chatTurnEvents(chatSessionClientFromStub(session), SESSION_ID, 0)),
			)

			expect(error).toBeInstanceOf(ChatSessionUnreachable)
		}),
	)
})
