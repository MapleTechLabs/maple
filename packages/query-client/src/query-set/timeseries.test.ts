import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr } from "effect"
import type { QueryEngineResult } from "@maple/domain/query-engine"
import type { QueryBuilderQueryDraftPayload, QuerySet } from "@maple/query-model"
import { buildExecutionWindows, LAB_EMPTY_RANGE_STRATEGY } from "./bucketing"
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

it("widens a fallback without trimming the fractional tail", () => {
	const endTime = "2026-01-02 01:00:00.500"
	const windows = buildExecutionWindows(WINDOW.startTime, endTime, LAB_EMPTY_RANGE_STRATEGY, true)
	assert.strictEqual(windows.length, 4)
	assert.isTrue(Arr.every(windows, (window) => window.endTime === endTime))
	assert.strictEqual(windows[1]?.startTime, "2026-01-01 01:00:00.500")
})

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
	it.effect("draws a quiet bucket as zero requests, never as a 0 ms latency", () =>
		Effect.gen(function* () {
			const { executor } = makeExecutor(() =>
				ok([point("2026-01-02T00:00:00.000Z", { all: 120 }), point("2026-01-02T00:05:00.000Z", {})]),
			)
			const quietRow = (
				aggregation: string,
				dataSource: "traces" | "product_events" = "traces",
				valueField = "",
			) =>
				Effect.map(
					runTimeseriesQuerySet(executor, {
						querySet: set({ queries: [draft({ dataSource, aggregation, valueField })] }),
						...WINDOW,
					}),
					({ rows }) => rows[1],
				)

			assert.deepStrictEqual(yield* quietRow("count"), { bucket: "2026-01-02T00:05:00.000Z", A: 0 })
			assert.deepStrictEqual(yield* quietRow("persons", "product_events"), {
				bucket: "2026-01-02T00:05:00.000Z",
				A: 0,
			})
			assert.deepStrictEqual(yield* quietRow("p95_duration"), { bucket: "2026-01-02T00:05:00.000Z" })

			// An aggregate over a span attribute is a reading too, except its sum.
			assert.deepStrictEqual(yield* quietRow("avg", "traces", "attr.gen_ai.usage.cost"), {
				bucket: "2026-01-02T00:05:00.000Z",
			})
			assert.deepStrictEqual(yield* quietRow("sum", "traces", "attr.gen_ai.usage.cost"), {
				bucket: "2026-01-02T00:05:00.000Z",
				A: 0,
			})
		}),
	)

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
		it.effect("forgets a query's interval when a constant reuses its alias", () =>
			Effect.gen(function* () {
				const { executor } = makeExecutor(({ query, startTime }) => {
					const current = startTime === WINDOW.startTime
					const fine = query.kind === "timeseries" && query.bucketSeconds === 60
					const buckets = current
						? fine
							? ["00:00", "00:01"]
							: ["00:00"]
						: fine
							? ["23:58", "23:59", "00:00"]
							: ["23:55", "00:00"]
					return ok(
						Arr.map(buckets, (time) =>
							point(
								`2026-01-${time === "00:00" || time === "00:01" ? "02" : "01"}T${time}:00.000Z`,
								{ all: 1 },
							),
						),
					)
				})
				const result = yield* runTimeseriesQuerySet(executor, {
					querySet: set({
						queries: [
							draft({ hidden: true, stepInterval: "5m" }),
							draft({ id: "q-2", name: "B", hidden: true, stepInterval: "1m" }),
						],
						formulas: [
							{ id: "k", name: "A", expression: "42", legend: "", hidden: true },
							{ id: "f", name: "F", expression: "A + B", legend: "" },
						],
						comparison: { mode: "previous_period" },
					}),
					startTime: WINDOW.startTime,
					endTime: "2026-01-02 00:01:30",
				})
				assert.deepStrictEqual(result.rows, [
					{ bucket: "2026-01-02T00:00:00.000Z", F: 43, "F (prev)": 43, "F (%Δ)": 0 },
					{ bucket: "2026-01-02T00:01:00.000Z", F: 43, "F (prev)": 43, "F (%Δ)": 0 },
				])
			}),
		)

		it.effect("pairs formulas on the shared boundaries of different operand grids", () =>
			Effect.gen(function* () {
				const { executor } = makeExecutor(({ query, startTime }) => {
					const current = startTime === WINDOW.startTime
					const fine = query.kind === "timeseries" && query.bucketSeconds === 60
					const buckets = current
						? ["2026-01-02T00:00:00.000Z"]
						: [
								fine ? "2026-01-01T23:58:00.000Z" : "2026-01-01T23:55:00.000Z",
								"2026-01-02T00:00:00.000Z",
							]
					return ok(Arr.map(buckets, (bucket) => point(bucket, { all: 4 })))
				})
				const result = yield* runTimeseriesQuerySet(executor, {
					querySet: set({
						queries: [
							draft({ hidden: true, stepInterval: "1m" }),
							draft({ id: "q-2", name: "B", hidden: true, stepInterval: "5m" }),
						],
						formulas: [
							{ id: "f", name: "F", expression: "A / B", legend: "Rate" },
							{ id: "g", name: "G", expression: "42", legend: "Goal" },
						],
						comparison: { mode: "previous_period" },
					}),
					startTime: WINDOW.startTime,
					endTime: "2026-01-02 00:01:30",
				})
				assert.deepStrictEqual(result.rows, [
					{
						bucket: "2026-01-02T00:00:00.000Z",
						Rate: 1,
						"Rate (prev)": 1,
						"Rate (%Δ)": 0,
						Goal: 42,
						"Goal (prev)": 42,
						"Goal (%Δ)": 0,
					},
				])
			}),
		)

		it.effect("aligns a non-integral period to the engine grid, including a hidden formula operand", () =>
			Effect.gen(function* () {
				const { executor, requests } = makeExecutor(({ startTime }) =>
					startTime === WINDOW.startTime
						? ok([
								point("2026-01-02T00:00:00.000Z", { all: 5 }),
								point("2026-01-02T00:01:00.000Z", { all: 5 }),
							])
						: ok([
								point("2026-01-01T23:58:00.000Z", { all: 5 }),
								point("2026-01-01T23:59:00.000Z", { all: 5 }),
								point("2026-01-02T00:00:00.000Z", { all: 5 }),
							]),
				)
				const result = yield* runTimeseriesQuerySet(executor, {
					querySet: set({
						queries: [draft({ hidden: true, stepInterval: "1m" })],
						formulas: [{ id: "f", name: "F", expression: "A * 2", legend: "Double" }],
						comparison: { mode: "previous_period" },
					}),
					startTime: WINDOW.startTime,
					endTime: "2026-01-02 00:01:30.500",
				})
				assert.strictEqual(requests[1]?.startTime, "2026-01-01 23:58:29.500")
				assert.strictEqual(requests[1]?.endTime, WINDOW.startTime)
				assert.deepStrictEqual(result.rows, [
					{ bucket: "2026-01-02T00:00:00.000Z", Double: 10, "Double (prev)": 10, "Double (%Δ)": 0 },
					{ bucket: "2026-01-02T00:01:00.000Z", Double: 10, "Double (prev)": 10, "Double (%Δ)": 0 },
				])
			}),
		)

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
