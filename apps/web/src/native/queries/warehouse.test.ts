// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Query } from "@effect/ui"
import { type QueryEngineBatchOutcome, QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { executeQueryEngine, extractCount } from "@maple/web-data/warehouse/effect-utils"
import { WarehouseExecutor } from "@maple/web-data/warehouse/warehouse-services"
import { Array as Arr, Effect, Exit, Layer, Ref, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { makeExecuteBatcher } from "../../data/execute-batcher"
import { ReadCache } from "../../data/read-cache"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

const Window = Schema.Struct({ startTime: Schema.String, endTime: Schema.String })
type Args = { readonly orgId: string; readonly window: typeof Window.Type }

/** A compiled warehouse read: the log line count over a window, typed as a number. */
const logCountRead = cachedRead({
	operation: "logsCount",
	idleTtlMs: 30_000,
	schema: Schema.Number,
	orgId: ({ orgId }: Args) => orgId,
	input: ({ window }) => window,
	load: ({ window }) =>
		warehouseRead(
			executeQueryEngine(
				"logsCount",
				new QueryEngineExecuteRequest({ ...window, query: { kind: "count", source: "logs" } }),
			).pipe(Effect.map(extractCount)),
		),
})

class LogCount extends Query.Service<LogCount>()("test/LogCount", {
	args: { orgId: Schema.String, window: Window },
	success: Schema.Number,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(logCountRead.fetcher)
}

const day = { startTime: "2026-11-11 10:00:00", endTime: "2026-11-12 10:00:00" }
const hour = { startTime: "2026-11-12 09:00:00", endTime: "2026-11-12 10:00:00" }

/** The app's batcher over a fake execute-batch endpoint that records each batch's size. */
const run = <A, E>(
	answer: (request: QueryEngineExecuteRequest) => QueryEngineBatchOutcome,
	body: (batches: Ref.Ref<ReadonlyArray<number>>) => Effect.Effect<A, E, LogCount | Query.Cache>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const batches = yield* Ref.make<ReadonlyArray<number>>([])
			const batcher = yield* makeExecuteBatcher((requests) =>
				Effect.as(
					Ref.update(batches, (sizes) => [...sizes, requests.length]),
					Arr.map(requests, answer),
				),
			)
			return yield* body(batches).pipe(
				Effect.provide(
					Layer.merge(LogCount.layer, Query.layer()).pipe(
						Layer.provide([ReadCache.layer, Layer.succeed(WarehouseExecutor, batcher)]),
					),
				),
			)
		}).pipe(Effect.scoped),
	)

const counted = (total: number) => (): QueryEngineBatchOutcome => ({
	outcome: "success",
	result: { kind: "count", source: "logs", data: { total } },
})

describe("warehouse queries in native pages", () => {
	test("two queries fetched together go out in one execute batch, each with typed rows", () =>
		run(counted(7), (batches) =>
			Effect.gen(function* () {
				const [a, b] = yield* Effect.all(
					[
						LogCount.get({ orgId: "org_a", window: day }),
						LogCount.get({ orgId: "org_a", window: hour }),
					],
					{ concurrency: "unbounded" },
				)
				expect([a, b]).toEqual([7, 7])
				expect(yield* Ref.get(batches)).toEqual([2])
			}),
		))

	test("a failed warehouse read is the LoadFailure the page's error state shows", () =>
		run(
			() => ({ outcome: "failure", error: toLoadFailure("The query timed out") }),
			() =>
				Effect.gen(function* () {
					const exit = yield* Effect.exit(LogCount.get({ orgId: "org_a", window: day }))
					expect(Exit.isFailure(exit)).toBe(true)
					const failure = Exit.findErrorOption(exit)
					expect(failure._tag === "Some" && Schema.is(LoadFailure)(failure.value)).toBe(true)
				}),
		))
})
