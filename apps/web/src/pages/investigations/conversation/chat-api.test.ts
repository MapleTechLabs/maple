import { describe, it } from "@effect/vitest"
import { Number as Num, Effect, Fiber, Ref, Stream, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect } from "vitest"
import { MapleSyncHttpClient } from "../../../platform/api-clients"
import { ChatHistoryResponse, ChatMessage } from "@maple/domain/chat-session"
import { HISTORY_RETRY_DELAY, loadHistory, missedFailure, tailEvents } from "./chat-api"

// The live tail's reconnects: a server that closes cleanly must not be re-dialled in a hot loop.

const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`

/** Answers each `/events` request with the next body (the last one repeats), counting the requests. */
const tailWith = (bodies: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const requests = yield* Ref.make(0)
		const client = HttpClient.make((request) =>
			Ref.getAndUpdate(requests, (count) => count + 1).pipe(
				Effect.map((index) =>
					HttpClientResponse.fromWeb(
						request,
						new Response(bodies[Num.ReducerMin.combine(index, bodies.length - 1)], {
							status: 200,
						}),
					),
				),
			),
		)
		const outputs = yield* Stream.runCollect(tailEvents("org_acme:default", 0)).pipe(
			Effect.provideService(MapleSyncHttpClient, client),
		)
		return { outputs, requests: yield* Ref.get(requests) }
	})

describe("tailEvents", () => {
	it.live("keeps a replacement attempt in the same batch and stops at its final event", () =>
		Effect.gen(function* () {
			const { outputs, requests } = yield* tailWith([
				frame({
					type: "turn-end",
					seq: 1,
					messageId: "old",
					reason: "error",
					nextMessageId: "resumed",
				}) +
					frame({ type: "turn-start", seq: 2, messageId: "resumed" }) +
					frame({ type: "text-delta", seq: 3, messageId: "resumed", text: "Evidence" }) +
					frame({ type: "turn-end", seq: 4, messageId: "resumed", reason: "stop" }) +
					frame({ type: "turn-start", seq: 5, messageId: "later" }),
			])
			expect(requests).toBe(1)
			expect(
				Arr.flatMap(outputs, (output) =>
					output._tag === "Events" ? Arr.map(output.events, (event) => event.seq) : [],
				),
			).toEqual([1, 2, 3, 4])
		}),
	)
	it.live("a clean close after new events reconnects from the last seq until the turn ends", () =>
		Effect.gen(function* () {
			const { outputs, requests } = yield* tailWith([
				frame({ type: "text-delta", seq: 1, messageId: "r", text: "Hi" }),
				"",
				frame({ type: "turn-end", seq: 2, messageId: "r", reason: "stop" }),
			])
			expect(requests).toBe(3)
			expect(
				Arr.map(outputs, (output) =>
					output._tag === "Events" ? Arr.map(output.events, (event) => event.type) : output._tag,
				),
			).toEqual([["text-delta"], ["turn-end"]])
		}),
	)
})

describe("missedFailure", () => {
	const reply = (id: string) =>
		new ChatMessage({ id, role: "assistant", text: "Hi", toolCalls: [], createdAt: 1, startSeq: 1 })
	const failed = frame({ type: "turn-end", seq: 6, messageId: "r", reason: "error", error: "Overloaded" })

	/** The failure read for a thread at `cursor` by a device that heard up to seq 4. */
	const read = (
		body: string,
		options: { cursor?: number; running?: boolean; last?: string; heard?: number },
	) =>
		Effect.gen(function* () {
			const requests = yield* Ref.make(0)
			const client = HttpClient.make((request) =>
				Effect.as(
					Ref.update(requests, Num.increment),
					HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })),
				),
			)
			const failure = yield* missedFailure(
				"org_acme:default",
				options.heard ?? 4,
				new ChatHistoryResponse({
					messages: [reply(options.last ?? "r")],
					cursor: options.cursor ?? 6,
					running: options.running ?? false,
				}),
			).pipe(Effect.provideService(MapleSyncHttpClient, client))
			return [failure, yield* Ref.get(requests)]
		})

	it.live("says why the reply this device lost failed", () =>
		Effect.gen(function* () {
			expect(yield* read(failed, {})).toEqual(["Overloaded", 1])
			// A later reply settled the thread since.
			expect(yield* read(failed, { last: "later", cursor: 9 })).toEqual([null, 1])
			const stopped = frame({ type: "turn-end", seq: 6, messageId: "r", reason: "stop" })
			expect(yield* read(stopped, {})).toEqual([null, 1])
			// Events up to the thread's cursor hold no end: it does not wait for one.
			const text = frame({ type: "text-delta", seq: 6, messageId: "r", text: "Hi" })
			expect(yield* read(text, {})).toEqual([null, 1])
		}),
	)

	it.live("asks nothing when no reply was missed", () =>
		Effect.gen(function* () {
			expect(yield* read(failed, { heard: 0 })).toEqual([null, 0])
			expect(yield* read(failed, { heard: 6 })).toEqual([null, 0])
			expect(yield* read(failed, { running: true })).toEqual([null, 0])
		}),
	)
})

describe("loadHistory", () => {
	const history = JSON.stringify({ messages: [], cursor: 3, running: false })

	/** Answers each `/history` request with the next status (the last one repeats), counting the requests. */
	const historyWith = (statuses: ReadonlyArray<number>) =>
		Effect.gen(function* () {
			const requests = yield* Ref.make(0)
			const client = HttpClient.make((request) =>
				Ref.getAndUpdate(requests, (count) => count + 1).pipe(
					Effect.map((index) => {
						const status = statuses[Num.ReducerMin.combine(index, statuses.length - 1)] ?? 200
						return HttpClientResponse.fromWeb(
							request,
							new Response(status === 200 ? history : "{}", { status }),
						)
					}),
				),
			)
			const fiber = yield* loadHistory("org_acme:inv-1").pipe(
				Effect.provideService(MapleSyncHttpClient, client),
				Effect.result,
				Effect.forkChild,
			)
			yield* TestClock.adjust(HISTORY_RETRY_DELAY)
			return { result: yield* Fiber.join(fiber), requests: yield* Ref.get(requests) }
		})

	it.effect("does not retry a status that will not change, such as 404", () =>
		Effect.gen(function* () {
			const { requests } = yield* historyWith([404, 200])
			expect(requests).toBe(1)
		}),
	)
})
