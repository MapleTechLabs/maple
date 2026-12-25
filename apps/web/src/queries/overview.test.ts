import type { QueryEngineBatchOutcome, QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { WarehouseExecutor } from "@maple/web-data/warehouse/warehouse-services"
import { Deferred, Duration, Effect, Fiber, Layer, Ref, Array as Arr } from "effect"
import { Query } from "effect/ui"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "vitest"
import { makeExecuteBatcher } from "../data/execute-batcher"
import {
	GetOverviewFacets,
	GetOverviewSeries,
	loadLogVolume,
	loadOverviewSeries,
	loadThroughputRefinement,
} from "./overview"

const range = {
	orgId: "org_acme",
	startTime: "2026-11-11 10:00:00",
	endTime: "2026-11-12 10:00:00",
	environments: ["production"],
}

const empty = (request: QueryEngineExecuteRequest): QueryEngineBatchOutcome => ({
	outcome: "success",
	result: {
		kind: "timeseries",
		source:
			request.query.source === "metrics"
				? "metrics"
				: request.query.source === "logs"
					? "logs"
					: "traces",
		data: [],
	},
})

describe("the overview's independent reads", () => {
	test("slow logs and sampling refinement do not hold the request time series", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const batches = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
				// A raw log scan on a large org takes seconds; the time series answers fast.
				const batcher = yield* makeExecuteBatcher((requests) =>
					Effect.gen(function* () {
						const sources = Arr.map(requests, (request) => request.query.source)
						yield* Ref.update(batches, (sent) => [...sent, sources])
						yield* Effect.sleep(
							Duration.millis(Arr.some(sources, (source) => source !== "traces") ? 6000 : 300),
						)
						return Arr.map(requests, empty)
					}),
				)
				const done = yield* Ref.make<ReadonlyArray<string>>([])
				const run = <A, E>(label: string, effect: Effect.Effect<A, E, WarehouseExecutor>) =>
					Effect.forkChild(
						Effect.provideService(effect, WarehouseExecutor, batcher).pipe(
							Effect.tap(() => Ref.update(done, (labels) => [...labels, label])),
						),
					)

				const logs = yield* run("logs", loadLogVolume({ ...range, namespaces: undefined }))
				const refinement = yield* run(
					"refinement",
					loadThroughputRefinement({ ...range, environments: undefined }),
				)
				yield* run("series", loadOverviewSeries({ ...range, environments: undefined }))
				yield* TestClock.adjust("400 millis")

				expect(yield* Ref.get(batches)).toEqual([["logs"], ["metrics"], ["traces"]])
				expect(yield* Ref.get(done)).toEqual(["series"])

				yield* TestClock.adjust("6 seconds")
				expect(yield* Fiber.join(logs)).toEqual([])
				expect(yield* Fiber.join(refinement)).toEqual([])
				expect(yield* Ref.get(done)).toEqual(["series", "logs", "refinement"])
			}).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
		))

	test("a slow time series does not hold the facets that correct it, and is read once", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const batches = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
				const slow = yield* Deferred.make<void>()
				const batcher = yield* makeExecuteBatcher((requests) =>
					Effect.gen(function* () {
						const kinds = Arr.map(requests, (request) => request.query.kind)
						yield* Ref.update(batches, (sent) => [...sent, kinds])
						if (Arr.contains(kinds, "timeseries")) yield* Deferred.await(slow)
						return Arr.map(requests, (request): QueryEngineBatchOutcome =>
							request.query.kind === "facets"
								? {
										outcome: "success",
										result: { kind: "facets", source: "services", data: [] },
									}
								: empty(request),
						)
					}),
				)
				yield* Effect.gen(function* () {
					const { orgId, startTime, endTime } = range
					const guessed = yield* Effect.forkChild(GetOverviewSeries.get(range))
					// In one batch with the series, this would wait for it.
					yield* GetOverviewFacets.get({ orgId, startTime, endTime })
					// The page's own read joins the one in flight.
					const shown = yield* Effect.forkChild(GetOverviewSeries.get(range))
					yield* Effect.sleep("30 millis")
					yield* Deferred.succeed(slow, undefined)
					expect(yield* Fiber.join(shown)).toEqual(yield* Fiber.join(guessed))
					expect(yield* Ref.get(batches)).toEqual([["facets"], ["timeseries"]])
				}).pipe(
					Effect.provide(
						Layer.mergeAll(GetOverviewFacets.layer, GetOverviewSeries.layer, Query.layer()).pipe(
							Layer.provide(Layer.succeed(WarehouseExecutor, batcher)),
						),
					),
				)
			}).pipe(Effect.scoped),
		))
})
