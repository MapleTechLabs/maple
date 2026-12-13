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
	it.live("clean closes that deliver nothing back off and give up after the retry budget", () =>
		Effect.gen(function* () {
			const { outputs, requests } = yield* tailWith([""])
			expect(requests).toBe(4)
			expect(outputs).toEqual([{ _tag: "Failed", message: "Lost connection to chat." }])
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

	it.effect("an idle connection the server recycles reconnects without spending the retry budget", () =>
		Effect.gen(function* () {
			const requests = yield* Ref.make(0)
			const turnEnd = frame({ type: "turn-end", seq: 1, messageId: "r", reason: "stop" })
			// Five idle streams, each open past the quick-close window before closing empty, then the turn ends.
			const idleBody = Stream.toReadableStreamEffect(
				Stream.drain(Stream.fromEffect(Effect.sleep("6 seconds"))),
			)
			const client = HttpClient.make((request) =>
				Ref.getAndUpdate(requests, (count) => count + 1).pipe(
					Effect.flatMap((index): Effect.Effect<BodyInit> =>
						index < 5 ? idleBody : Effect.succeed(turnEnd),
					),
					Effect.map((body) =>
						HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })),
					),
				),
			)
			const fiber = yield* Stream.runCollect(tailEvents("org_acme:default", 0)).pipe(
				Effect.provideService(MapleSyncHttpClient, client),
				Effect.forkChild,
			)
			yield* TestClock.adjust("1 minute")
			const outputs = yield* Fiber.join(fiber)
			expect(yield* Ref.get(requests)).toBe(6)
			expect(Arr.map(outputs, (output) => output._tag)).toEqual(["Events"])
		}),
	)

	it.effect("a slow answer that closes empty still spends the retry budget", () =>
		Effect.gen(function* () {
			const requests = yield* Ref.make(0)
			// The dial stalls past the quick-close window, but the stream it opens closes at once.
			const client = HttpClient.make((request) =>
				Ref.getAndUpdate(requests, (count) => count + 1).pipe(
					Effect.andThen(Effect.sleep("6 seconds")),
					Effect.map(() => HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
				),
			)
			const fiber = yield* Stream.runCollect(tailEvents("org_acme:default", 0)).pipe(
				Effect.provideService(MapleSyncHttpClient, client),
				Effect.forkChild,
			)
			yield* TestClock.adjust("1 minute")
			const outputs = yield* Fiber.join(fiber)
			expect(yield* Ref.get(requests)).toBe(4)
			expect(outputs).toEqual([{ _tag: "Failed", message: "Lost connection to chat." }])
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

	it.effect("retries a 503 once and returns the transcript the second answer carries", () =>
		Effect.gen(function* () {
			const { result, requests } = yield* historyWith([503, 200])
			expect(requests).toBe(2)
			expect(result._tag === "Success" ? result.success.cursor : undefined).toBe(3)
		}),
	)

	it.effect("gives up after one retry when the session stays unavailable", () =>
		Effect.gen(function* () {
			const { result, requests } = yield* historyWith([503])
			expect(requests).toBe(2)
			expect(result._tag === "Failure" ? result.failure.message : undefined).toBe(
				"Couldn't load chat history: 503",
			)
		}),
	)

	it.effect("does not retry a status that will not change, such as 404", () =>
		Effect.gen(function* () {
			const { requests } = yield* historyWith([404, 200])
			expect(requests).toBe(1)
		}),
	)
})
