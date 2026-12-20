import {
	QUERY_ENGINE_BATCH_MAX,
	type QueryEngineBatchOutcome,
	QueryEngineExecuteRequest,
} from "@maple/domain/query-engine"
import { Effect, Exit, Fiber, Ref, type Scope, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "vitest"
import { MissingBatchResultError } from "@maple/web-data/warehouse/warehouse-services"
import { makeExecuteBatcher, type SendExecuteBatch } from "./execute-batcher"

const WINDOW_MS = 15

// The batcher never inspects the payload; the positional outcome tells the callers apart.
const request = (_index: number) =>
	new QueryEngineExecuteRequest({
		startTime: "2026-08-01 00:00:00",
		endTime: "2026-08-01 01:00:00",
		query: { kind: "count", source: "logs" },
	})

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
})
