import {
	QUERY_ENGINE_BATCH_MAX,
	type QueryEngineBatchOutcome,
	QueryEngineExecuteRequest,
} from "@maple/domain/query-engine"
import { Effect, Exit, Fiber, Ref, type Scope, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { assert, describe, expect, test } from "vitest"
import { MissingBatchResultError } from "@maple/web-data/warehouse/warehouse-services"
import { makeExecuteBatcher, type SendExecuteBatch } from "./execute-batcher"

const WINDOW_MS = 15

const timeout = {
	_tag: "@maple/http/errors/QueryEngineTimeoutError",
	type: "api_error",
	code: "query_engine_timeout",
	title: "Query timed out",
	message: "too slow",
	retryable: true,
	recovery: "retry",
} as const

// The batcher never inspects the payload; the positional outcome tells the callers apart.
const request = (_index: number) =>
	new QueryEngineExecuteRequest({
		startTime: "2026-08-01 00:00:00",
		endTime: "2026-08-01 01:00:00",
		query: { kind: "count", source: "logs" },
	})

const countOf = (outcome: { readonly result: { readonly kind: string; readonly data?: unknown } }) =>
	outcome.result.kind === "count" ? outcome.result.data : undefined

const echo = (requests: ReadonlyArray<QueryEngineExecuteRequest>): ReadonlyArray<QueryEngineBatchOutcome> =>
	Arr.map(requests, (_, index) => ({
		outcome: "success",
		result: { kind: "count", source: "logs", data: { total: index } },
	}))

/** A send that records each batch's size and answers with `reply`. */
const recording = (
	reply: (
		requests: ReadonlyArray<QueryEngineExecuteRequest>,
	) => ReadonlyArray<QueryEngineBatchOutcome> = echo,
) =>
	Effect.map(Ref.make<ReadonlyArray<number>>([]), (batches) => {
		const send: SendExecuteBatch<never> = (requests) =>
			Effect.as(
				Ref.update(batches, (sizes) => [...sizes, requests.length]),
				reply(requests),
			)
		return { batches, send }
	})

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
	Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())))

describe("makeExecuteBatcher", () => {
	test("queries from separate fibers inside one window go out as one request, when the window closes", () =>
		run(
			Effect.gen(function* () {
				const { batches, send } = yield* recording()
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const first = yield* Effect.forkChild(batcher.enqueue(request(0)))
				yield* TestClock.adjust("10 millis")
				const second = yield* Effect.forkChild(batcher.enqueue(request(1)))
				yield* TestClock.adjust("4 millis")
				expect(yield* Ref.get(batches)).toEqual([])
				yield* TestClock.adjust("1 millis")
				const responses = yield* Fiber.joinAll([first, second])
				expect(yield* Ref.get(batches)).toEqual([2])
				expect(Arr.map(responses, countOf)).toEqual([{ total: 0 }, { total: 1 }])
			}),
		))

	test("a full batch goes out at once and the overflow waits for a fresh window", () =>
		run(
			Effect.gen(function* () {
				const { batches, send } = yield* recording()
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const fibers = yield* Effect.forEach(
					Array.from({ length: QUERY_ENGINE_BATCH_MAX + 1 }, (_, index) => index),
					(index) => Effect.forkChild(batcher.enqueue(request(index))),
				)
				yield* TestClock.adjust("1 millis")
				expect(yield* Ref.get(batches)).toEqual([QUERY_ENGINE_BATCH_MAX])
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				yield* Fiber.joinAll(fibers)
				expect(yield* Ref.get(batches)).toEqual([QUERY_ENGINE_BATCH_MAX, 1])
			}),
		))

	test("a query after a full flush gets its own window, not the flushed batch's timer", () =>
		run(
			Effect.gen(function* () {
				const { batches, send } = yield* recording()
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const early = yield* Effect.forkChild(batcher.enqueue(request(0)))
				yield* TestClock.adjust("10 millis")
				const filling = yield* Effect.forEach([1, 2, 3], (index) =>
					Effect.forkChild(batcher.enqueue(request(index))),
				)
				yield* TestClock.adjust("1 millis")
				const late = yield* Effect.forkChild(batcher.enqueue(request(4)))
				// The first window's timer would fire here; the late query must keep waiting.
				yield* TestClock.adjust("5 millis")
				expect(yield* Ref.get(batches)).toEqual([QUERY_ENGINE_BATCH_MAX])
				yield* TestClock.adjust("10 millis")
				yield* Fiber.joinAll([early, ...filling, late])
				expect(yield* Ref.get(batches)).toEqual([QUERY_ENGINE_BATCH_MAX, 1])
			}),
		))

	test("each caller settles from its own outcome: one failing query does not fail its siblings", () =>
		run(
			Effect.gen(function* () {
				const { send } = yield* recording((requests) =>
					Arr.flatMap(requests, (_, index): ReadonlyArray<QueryEngineBatchOutcome> =>
						index === 1
							? [{ outcome: "failure", error: timeout }]
							: index === 2
								? []
								: echo(requests).slice(index, index + 1),
					),
				)
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const fibers = yield* Effect.forEach([0, 1, 2], (index) =>
					Effect.forkChild(Effect.exit(batcher.enqueue(request(index)))),
				)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				const [ok, timedOut, missing] = yield* Fiber.joinAll(fibers)
				assert.isDefined(ok)
				assert.isDefined(timedOut)
				assert.isDefined(missing)
				expect(Exit.isSuccess(ok)).toBe(true)
				// Rejected with its own public body, as the promise batcher rejects it.
				expect(timedOut).toEqual(Exit.fail(timeout))
				expect(missing).toEqual(
					Exit.fail(
						new MissingBatchResultError({
							message: "Batch response was missing a result for this query.",
						}),
					),
				)
			}),
		))

	test("a failed request fails every query in that batch with the same error", () =>
		run(
			Effect.gen(function* () {
				const error = { _tag: "TransportError", message: "Failed to fetch" }
				const batcher = yield* makeExecuteBatcher(() => Effect.fail(error), WINDOW_MS)
				const fibers = yield* Effect.forEach([0, 1], (index) =>
					Effect.forkChild(Effect.exit(batcher.enqueue(request(index)))),
				)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				expect(yield* Fiber.joinAll(fibers)).toEqual([Exit.fail(error), Exit.fail(error)])
			}),
		))

	test("a send that dies fails every query in that batch as unanswered, not with a crash or a wait", () =>
		run(
			Effect.gen(function* () {
				const batcher = yield* makeExecuteBatcher(() => Effect.die("decoder blew up"), WINDOW_MS)
				const fibers = yield* Effect.forEach([0, 1], (index) =>
					Effect.forkChild(Effect.exit(batcher.enqueue(request(index)))),
				)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				const unanswered = Exit.fail(
					new MissingBatchResultError({ message: "The batch request ended without an answer." }),
				)
				expect(yield* Fiber.joinAll(fibers)).toEqual([unanswered, unanswered])
			}),
		))

	test("an interrupted send fails every query in that batch without interrupting its callers", () =>
		run(
			Effect.gen(function* () {
				const batcher = yield* makeExecuteBatcher(() => Effect.interrupt, WINDOW_MS)
				const fibers = yield* Effect.forEach([0, 1], (index) =>
					Effect.forkChild(Effect.exit(batcher.enqueue(request(index)))),
				)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				const exits = yield* Fiber.joinAll(fibers)
				expect(Arr.every(exits, Exit.isFailure)).toBe(true)
				expect(Arr.some(exits, Exit.hasInterrupts)).toBe(false)
			}),
		))

	test("a query whose caller is interrupted inside the window is never sent", () =>
		run(
			Effect.gen(function* () {
				const { batches, send } = yield* recording()
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const superseded = yield* Effect.forkChild(batcher.enqueue(request(0)))
				yield* TestClock.adjust("5 millis")
				yield* Fiber.interrupt(superseded)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				expect(yield* Ref.get(batches)).toEqual([])
			}),
		))

	test("an interrupted caller leaves its siblings in the batch", () =>
		run(
			Effect.gen(function* () {
				const { batches, send } = yield* recording()
				const batcher = yield* makeExecuteBatcher(send, WINDOW_MS)
				const superseded = yield* Effect.forkChild(batcher.enqueue(request(0)))
				const kept = yield* Effect.forkChild(batcher.enqueue(request(1)))
				yield* TestClock.adjust("5 millis")
				yield* Fiber.interrupt(superseded)
				yield* TestClock.adjust(`${WINDOW_MS} millis`)
				expect(countOf(yield* Fiber.join(kept))).toEqual({ total: 0 })
				expect(yield* Ref.get(batches)).toEqual([1])
			}),
		))
})
