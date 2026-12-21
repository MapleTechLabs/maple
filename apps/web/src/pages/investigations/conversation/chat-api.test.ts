import { describe, it } from "@effect/vitest"
import { Number as Num, Effect, Fiber, Ref, Stream, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect } from "vitest"
import { MapleSyncHttpClient } from "../../../platform/api-clients"
import { HISTORY_RETRY_DELAY, loadHistory, tailEvents } from "./chat-api"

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
