import { describe, it } from "@effect/vitest"
import { Number as Num, Effect, Fiber, Ref, Stream, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect } from "vitest"
import { MapleSyncHttpClient } from "../../../platform/api-clients"
import { ChatHistoryResponse, ChatMessage } from "@maple/domain/chat-session"
import { FAILURE_READ_TIMEOUT, HISTORY_RETRY_DELAY, loadHistory, missedEnd, tailEvents } from "./chat-api"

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

describe("missedEnd", () => {
	const reply = (id: string) =>
		new ChatMessage({ id, role: "assistant", text: "Hi", toolCalls: [], createdAt: 1, startSeq: 1 })
	const end = (seq: number, messageId: string, error?: string) =>
		error === undefined
			? { type: "turn-end", seq, messageId, reason: "stop" }
			: { type: "turn-end", seq, messageId, reason: "error", error }
	const cut = (seq: number, messageId: string) => ({
		type: "turn-end",
		seq,
		messageId,
		reason: "max-steps",
	})
	const text = (seq: number) => ({ type: "text-delta", seq, messageId: "r", text: "Hi" })

	/** The failure read off `log` by a device that heard up to `heard`, and the requests it took. */
	const read = (
		log: ReadonlyArray<{ readonly seq: number }>,
		options: { heard?: number | null; running?: boolean; last?: string } = {},
	) =>
		Effect.gen(function* () {
			const requests = yield* Ref.make(0)
			const client = HttpClient.make((request) => {
				const cursor = Number(new URL(request.url, "http://localhost").searchParams.get("cursor"))
				const body = Arr.join(
					Arr.map(
						Arr.filter(log, (event) => event.seq > cursor),
						frame,
					),
					"",
				)
				return Effect.as(
					Ref.update(requests, Num.increment),
					HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })),
				)
			})
			const end = yield* missedEnd(
				"org_acme:default",
				options.heard === undefined ? 4 : options.heard,
				new ChatHistoryResponse({
					messages: [reply(options.last ?? "r")],
					cursor: log.at(-1)?.seq ?? 0,
					running: options.running ?? false,
				}),
			).pipe(Effect.provideService(MapleSyncHttpClient, client))
			return [end.failure, yield* Ref.get(requests), end.isCutShort]
		})

	it.live("says why the reply this device lost failed", () =>
		Effect.gen(function* () {
			expect(yield* read([text(5), end(6, "r", "Overloaded")])).toEqual(["Overloaded", 1, false])
			expect(yield* read([text(5), end(6, "r")])).toEqual([null, 1, false])
			// The first reply of a new thread, lost before its first event.
			expect(yield* read([text(1), end(2, "r", "Overloaded")], { heard: 0 })).toEqual([
				"Overloaded",
				1,
				false,
			])
			// Events up to the thread's cursor hold no end: it does not wait for one.
			expect(yield* read([text(5), text(6)])).toEqual([null, 1, null])
		}),
	)

	it.live("says when the reply this device lost stopped at the step limit", () =>
		Effect.gen(function* () {
			expect(yield* read([text(5), cut(6, "r")])).toEqual([null, 1, true])
			expect(yield* read([cut(6, "a"), text(7), end(8, "r")])).toEqual([null, 2, false])
		}),
	)

	it.live("goes by the thread's last reply when several were missed", () =>
		Effect.gen(function* () {
			const failedLast = [end(6, "a"), text(7), end(8, "r", "Overloaded")]
			expect(yield* read(failedLast)).toEqual(["Overloaded", 2, false])
			expect(yield* read([end(6, "a", "Overloaded"), text(7), end(8, "r")])).toEqual([null, 2, false])
			// What follows the last end does not hide it.
			expect(yield* read([end(6, "r", "Overloaded"), text(7)])).toEqual(["Overloaded", 2, false])
			expect(yield* read([end(6, "a", "Overloaded"), text(7)])).toEqual([null, 2, false])
		}),
	)

	it.effect("fails when the end cannot be read, so the reload offers another try", () =>
		Effect.gen(function* () {
			const missed = (client: HttpClient.HttpClient) =>
				Effect.gen(function* () {
					const thread = new ChatHistoryResponse({
						messages: [reply("r")],
						cursor: 6,
						running: false,
					})
					const fiber = yield* missedEnd("org_acme:default", 4, thread).pipe(
						Effect.provideService(MapleSyncHttpClient, client),
						Effect.flip,
						Effect.forkChild,
					)
					yield* TestClock.adjust(FAILURE_READ_TIMEOUT)
					return (yield* Fiber.join(fiber)).message
				})
			const refusing = HttpClient.make((request) =>
				Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 500 }))),
			)
			expect(yield* missed(refusing)).toBe("Chat stream request failed: 500")
			expect(yield* missed(HttpClient.make(() => Effect.never))).toBe("Lost connection to chat.")
		}),
	)

	it.live("asks nothing when no reply was missed", () =>
		Effect.gen(function* () {
			const log = [end(6, "r", "Overloaded")]
			expect(yield* read(log, { heard: null })).toEqual([null, 0, null])
			expect(yield* read(log, { heard: 6 })).toEqual([null, 0, null])
			expect(yield* read(log, { running: true })).toEqual([null, 0, null])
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
