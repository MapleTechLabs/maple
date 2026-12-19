import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { QueryEngineResult } from "@maple/domain/query-engine"
import type { QueryBuilderQueryDraftPayload, QuerySet } from "@maple/query-model"
import { runBreakdownQuerySet } from "./breakdown"
import { runQuerySet } from "./dispatch"

import type { QuerySetExecutor, QuerySetExecuteRequest } from "./port"
import * as Arr from "effect/Array"

class FakeError {
	constructor(readonly message: string) {}
}

type FakeResponse =
	| { readonly _tag: "ok"; readonly result: QueryEngineResult }
	| { readonly _tag: "fail"; readonly error: FakeError }

const breakdown = (data: ReadonlyArray<{ name: string; value: number }>): FakeResponse => ({
	_tag: "ok",
	result: { kind: "breakdown", source: "traces", data },
})

const list = (data: ReadonlyArray<Record<string, unknown>>): FakeResponse => ({
	_tag: "ok",
	result: { kind: "list", source: "traces", data },
})

const timeseries = (
	data: ReadonlyArray<{ bucket: string; series: Record<string, number> }>,
): FakeResponse => ({
	_tag: "ok",
	result: { kind: "timeseries", source: "traces", data },
})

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

// A breakdown needs a real group-by dimension, and the lowering only reads
// `groupBy` when its add-on is switched on — the same gate the builder UI uses.
const draft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}): QueryBuilderQueryDraftPayload => ({
	id: "q-1",
	name: "A",
	dataSource: "traces",
	aggregation: "count",
	groupBy: ["service"],
	addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
	...overrides,
})

const set = (overrides: Partial<QuerySet> = {}): QuerySet => ({ queries: [draft()], ...overrides })

const WINDOW = { startTime: "2026-01-02 00:00:00", endTime: "2026-01-02 01:00:00" }

describe("runBreakdownQuerySet", () => {
	it.effect("keeps all measures and category names when legends repeat across a sparse join", () =>
		Effect.gen(function* () {
			const { executor } = makeExecutor(({ query }) =>
				query.kind === "breakdown" && query.source === "logs"
					? breakdown([
							{ name: "api", value: 3 },
							{ name: "edge", value: 8 },
						])
					: breakdown([{ name: "api", value: 2 }]),
			)
			const result = yield* runBreakdownQuerySet(executor, {
				querySet: set({
					queries: [
						draft({ id: "t", legend: "name" }),
						draft({ id: "l", name: "B", dataSource: "logs", legend: "name" }),
					],
				}),
				...WINDOW,
			})
			assert.deepStrictEqual(result.rows, [
				{ name: "api", "name (2)": 2, "name (3)": 3 },
				{ name: "edge", "name (2)": 0, "name (3)": 8 },
			])
		}),
	)

	/**
	 * The asymmetry with the timeseries path: here a failing query never escapes,
	 * so one broken query cannot blank a chart that has a working one.
	 */
	it.effect("folds every per-query failure, including the first, into a status", () =>
		Effect.gen(function* () {
			const { executor } = makeExecutor((request) =>
				request.query.kind === "breakdown" && request.query.source === "logs"
					? fail("logs are down")
					: breakdown([{ name: "api", value: 9 }]),
			)

			const result = yield* runBreakdownQuerySet(executor, {
				querySet: set({
					queries: [draft({ id: "l", dataSource: "logs" }), draft({ id: "t" })],
				}),
				...WINDOW,
			})

			assert.strictEqual(result.diagnostics[0].status, "error")
			assert.strictEqual(Arr.getUnsafe(result.diagnostics, 1).status, "success")
			// One survivor, so it keeps the narrow single-query shape.
			assert.deepStrictEqual(result.rows, [{ name: "api", value: 9 }])
		}),
	)
})

describe("runQuerySet", () => {
	it.effect("dispatches each shape to its runner and tags the output", () =>
		Effect.gen(function* () {
			const { executor } = makeExecutor((request) => {
				if (request.query.kind === "breakdown") return breakdown([{ name: "api", value: 1 }])
				if (request.query.kind === "list") return list([{ TraceId: "abc" }])
				return timeseries([{ bucket: "2026-01-02T00:00:00.000Z", series: { all: 2 } }])
			})

			const ts = yield* runQuerySet(executor, {
				querySet: set(),
				resultShape: "timeseries",
				...WINDOW,
			})
			const bd = yield* runQuerySet(executor, {
				querySet: set(),
				resultShape: "breakdown",
				...WINDOW,
			})
			const ls = yield* runQuerySet(executor, { querySet: set(), resultShape: "list", ...WINDOW })

			assert.strictEqual(ts.shape, "timeseries")
			assert.strictEqual(bd.shape, "breakdown")
			assert.strictEqual(ls.shape, "list")
			if (ls.shape !== "list") return
			assert.deepStrictEqual(ls.rows, [{ TraceId: "abc" }])
		}),
	)
})
