import { assert, describe, it } from "@effect/vitest"
import { ServiceName } from "@maple/domain"
import { QueryEngineExecuteRequest, type QuerySpec } from "@maple/domain/query-engine"
import { Effect } from "effect"
import { validateExecute } from "./validation"

const validate = (query: QuerySpec, endTime: string) =>
	validateExecute(new QueryEngineExecuteRequest({ startTime: "2026-01-01 00:00:00", endTime, query }))

describe("execute validation", () => {
	it.effect("accepts exactly 1,500 points and rejects one more", () =>
		Effect.gen(function* () {
			const query = { kind: "timeseries", source: "traces", metric: "count", bucketSeconds: 1 } as const
			const range = yield* validate(query, "2026-01-01 00:25:00")
			assert.strictEqual(range.rangeSeconds, 1500)
			const error = yield* Effect.flip(validate(query, "2026-01-01 00:25:01"))
			assert.strictEqual(error.message, "Timeseries query too expensive")
			assert.include(error.details, "Requested 1501 points, maximum is 1500")
		}),
	)

	it.effect("requires a key to group traces by attribute", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				validate(
					{ kind: "timeseries", source: "traces", metric: "count", groupBy: ["attribute"] },
					"2026-01-01 00:05:00",
				),
			)
			assert.strictEqual(error.message, "Invalid traces attribute filters")
		}),
	)

	const breakdown = { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" } as const

	const filtered = { ...breakdown, filters: { serviceName: ServiceName.make("checkout") } }
	it.effect("accepts a calendar month across a DST change for breakdowns, facets and stats", () =>
		Effect.gen(function* () {
			// Berlin's October preset includes the hour the clocks went back.
			const window = { startTime: "2026-10-07 12:30:00", endTime: "2026-11-07 13:30:00" }
			const queries: ReadonlyArray<QuerySpec> = [
				filtered,
				{ kind: "facets", source: "traces" },
				{ kind: "stats", source: "traces" },
			]
			for (const query of queries) {
				const range = yield* validateExecute(new QueryEngineExecuteRequest({ ...window, query }))
				assert.strictEqual(range.rangeSeconds, (31 * 24 + 1) * 3600, query.kind)
			}
		}),
	)

	it.effect("allows a four-day breakdown with a service name filter", () =>
		Effect.gen(function* () {
			const range = yield* validate(filtered, "2026-01-05 00:00:00")
			assert.strictEqual(range.rangeSeconds, 4 * 86400)
		}),
	)

	it.effect("requires a narrowing filter beyond one day of trace breakdowns", () =>
		Effect.gen(function* () {
			yield* validate(breakdown, "2026-01-02 00:00:00")
			const error = yield* Effect.flip(validate(breakdown, "2026-01-02 00:00:01"))
			assert.strictEqual(error.message, "Breakdown query too broad without filters")
			assert.strictEqual(error.fittingRangeSeconds, 86400)
		}),
	)

	it.effect("enforces the overall range limit even with a narrowing filter", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(validate(filtered, "2026-04-03 00:00:00"))
			assert.strictEqual(error.message, "Time range too large")
		}),
	)

	it.effect("allows 93 days for product-event breakdowns without a filter", () =>
		Effect.gen(function* () {
			const query = {
				kind: "breakdown",
				source: "product_events",
				metric: "count",
				groupBy: "event_name",
			} as const
			yield* validate(query, "2026-04-04 00:00:00")
			const error = yield* Effect.flip(validate(query, "2026-04-04 00:00:01"))
			assert.strictEqual(error.message, "Time range too large")
			assert.include(error.details[0] ?? "", "93 days")
		}),
	)

	it.effect("requires a property for numeric product-event metrics", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				validate(
					{ kind: "timeseries", source: "product_events", metric: "avg" },
					"2026-01-02 00:00:00",
				),
			)
			assert.strictEqual(error.message, "Invalid product events numeric metric")
		}),
	)
})
