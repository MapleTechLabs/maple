import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr } from "effect"
import type { QueryEngineResult } from "@maple/domain/query-engine"
import type { QueryBuilderQueryDraftPayload, QuerySet } from "@maple/query-model"
import { LAB_EMPTY_RANGE_STRATEGY } from "./bucketing"
import type { QuerySetExecutor, QuerySetExecuteRequest } from "./port"
import { runTimeseriesQuerySet } from "./timeseries"
import { runQuerySetWindow } from "./window"

/**
 * The runner is defined entirely by what it asks a `QuerySetExecutor` for and
 * what it does with the answers, so these tests drive it with an in-memory one.
 * No HTTP, no warehouse — which is the point of the port existing.
 */
class FakeError {
	constructor(readonly message: string) {}
}

type FakeResponse =
	| { readonly _tag: "ok"; readonly result: QueryEngineResult }
	| { readonly _tag: "fail"; readonly error: FakeError }

/** A successful timeseries answer carrying these points. */
const ok = (points: ReadonlyArray<{ bucket: string; series: Record<string, number> }>): FakeResponse => ({
	_tag: "ok",
	result: { kind: "timeseries", source: "traces", data: points },
})

/** Any other result shape — the "host answered a different question" case. */
const raw = (result: QueryEngineResult): FakeResponse => ({ _tag: "ok", result })

const fail = (message: string): FakeResponse => ({ _tag: "fail", error: new FakeError(message) })

const makeExecutor = (respond: (request: QuerySetExecuteRequest) => FakeResponse) => {
	const requests: QuerySetExecuteRequest[] = []
	const executor: QuerySetExecutor<FakeError> = {
		execute: (request) =>
			Effect.suspend((): Effect.Effect<QueryEngineResult, FakeError> => {
				requests.push(request)
				const response = respond(request)
				return response._tag === "fail"
					? Effect.fail(response.error)
					: Effect.succeed(response.result)
			}),
		describeError: (error) => error.message,
	}
	return { executor, requests }
}

const draft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}): QueryBuilderQueryDraftPayload => ({
	id: "q-1",
	name: "A",
	dataSource: "traces",
	aggregation: "count",
	...overrides,
})

const set = (overrides: Partial<QuerySet> = {}): QuerySet => ({
	queries: [draft()],
	...overrides,
})

const WINDOW = { startTime: "2026-01-02 00:00:00", endTime: "2026-01-02 01:00:00" }

const point = (bucket: string, series: Record<string, number>) => ({ bucket, series })

describe("runQuerySetWindow", () => {
	it.effect("treats a non-timeseries result as no data rather than crashing the set", () =>
		Effect.gen(function* () {
			const { executor } = makeExecutor(() => raw({ kind: "breakdown", source: "traces", data: [] }))

			const result = yield* runQuerySetWindow(executor, {
				queries: [draft()],
				formulas: [],
				...WINDOW,
			})

			assert.strictEqual(Arr.getUnsafe(result.queryResults, 0).status, "success")
			assert.deepStrictEqual(Arr.getUnsafe(result.queryResults, 0).data, [])
		}),
	)

	it.effect("skips a failing fallback window rather than failing the query", () =>
		Effect.gen(function* () {
			// The caller asked about the primary window; a speculative widening that
			// is too expensive must not turn a working chart into an error.
			const { executor } = makeExecutor((request) =>
				request.startTime === WINDOW.startTime
					? ok([])
					: request.startTime === "2026-01-01 01:00:00"
						? fail("too expensive")
						: ok([point("2026-01-01T00:00:00.000Z", { all: 5 })]),
			)

			const result = yield* runQuerySetWindow(executor, {
				queries: [draft()],
				formulas: [],
				...WINDOW,
				fallback: LAB_EMPTY_RANGE_STRATEGY,
			})

			assert.strictEqual(Arr.getUnsafe(result.queryResults, 0).status, "success")
			assert.isTrue(Arr.getUnsafe(result.diagnostics, 0).fallbackUsed)
			assert.include(
				Arr.join(Arr.getUnsafe(result.queryResults, 0).warnings, " "),
				"used fallback window",
			)
		}),
	)
})

describe("runTimeseriesQuerySet", () => {
	it.effect("skips disabled queries but still runs hidden ones, so formulas keep their operands", () =>
		Effect.gen(function* () {
			const { executor, requests } = makeExecutor(() =>
				ok([point("2026-01-02T00:00:00.000Z", { all: 4 })]),
			)

			const result = yield* runTimeseriesQuerySet(executor, {
				querySet: set({
					queries: [
						draft({ id: "a", name: "A", hidden: true }),
						draft({ id: "b", name: "B", enabled: false }),
					],
					formulas: [{ id: "f", name: "F", expression: "A * 2", legend: "Doubled" }],
				}),
				...WINDOW,
			})

			// One execute: the disabled query never ran, the hidden one did.
			assert.strictEqual(requests.length, 1)
			// Only the formula is plotted — the hidden operand is dropped AFTER it fed
			// the formula, not before.
			assert.deepStrictEqual(result.rows, [{ bucket: "2026-01-02T00:00:00.000Z", Doubled: 8 }])
		}),
	)

	describe("previous_period comparison", () => {
		/**
		 * Widening the comparison window would compare the requested period against
		 * a differently-sized one, which is a wrong answer rather than a missing one.
		 */
		it.effect("never widens the previous window, even when a fallback strategy is set", () =>
			Effect.gen(function* () {
				const { executor, requests } = makeExecutor((request) =>
					request.startTime === WINDOW.startTime
						? ok([point("2026-01-02T00:00:00.000Z", { all: 1 })])
						: ok([]),
				)

				yield* runTimeseriesQuerySet(executor, {
					querySet: set({ comparison: { mode: "previous_period" } }),
					...WINDOW,
					fallback: LAB_EMPTY_RANGE_STRATEGY,
				})

				// Primary succeeded on its first try, so the only other request is the
				// single un-widened previous window.
				assert.deepStrictEqual(
					Arr.map(requests, (r) => r.startTime),
					[WINDOW.startTime, "2026-01-01 23:00:00"],
				)
			}),
		)
	})
})
