import { OrgId } from "@maple/domain"
import { Query } from "effect/ui"
import { Array as Arr, Effect, Layer, Ref, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { DESKTOP_MEDIA, toNativeContext } from "../context"
import { page as recommendationPage } from "../pages/recommendations"
import type { PageContext } from "../page-context"
import { AppRoute } from "../route"
import { preloadQuery, preloadThen, readQuery } from "./define"
import { LoadChartRuntime } from "./chart-env"
import { ListRecommendations } from "./recommendations"

const Count = Schema.Struct({ count: Schema.Number })

class CountThings extends Query.Service<CountThings>()("test/CountThings", {
	args: { orgId: Schema.String },
	success: Count,
	error: Schema.String,
	staleTime: "1 minute",
}) {}

/** CountThings whose fetch counts its runs and answers with the run number; `failFirst` refuses run 1. */
const counting = (failFirst = false) =>
	Effect.map(Ref.make(0), (runs) => ({
		runs,
		query: {
			get: (args: { readonly orgId: string }) => CountThings.get(args),
			invalidate: (args?: { readonly orgId: string }) => CountThings.invalidate(args),
			layer: CountThings.toLayer(() =>
				Effect.flatMap(
					Ref.updateAndGet(runs, (n) => n + 1),
					(count) =>
						failFirst && count === 1 ? Effect.fail("refused") : Effect.succeed({ count }),
				),
			),
		},
	}))

/** One app query cache, as the root runtime holds it for every page. */
const run = <A, E>(effect: Effect.Effect<A, E, Query.Cache>) =>
	Effect.runPromise(Effect.provide(effect, Layer.fresh(Query.layer())))

test("reads through the app's query cache", async () => {
	// a link's preload answers the page's first read
	await run(
		Effect.gen(function* () {
			const { runs, query } = yield* counting()
			yield* preloadQuery(query, { orgId: "org_a" }).run
			expect(yield* readQuery(query, { orgId: "org_a" })).toEqual({ count: 1 })
			expect(yield* Ref.get(runs)).toBe(1)
		}),
	)

	// an argument the query does not have is a type error: it would warm an entry no page reads
	await run(
		Effect.gen(function* () {
			const { query } = yield* counting()
			// @ts-expect-error `tab` is no argument of the query
			yield* preloadQuery(query, { orgId: "org_a", tab: "gone" }).run
		}),
	)
	// so it is for a query that takes none
	preloadQuery(LoadChartRuntime, {})
	// @ts-expect-error the query takes no arguments
	preloadQuery(LoadChartRuntime, { tab: "gone" })
	// @ts-expect-error and for a read whose answer gives the next ones
	preloadThen(LoadChartRuntime, { tab: "gone" }, () => [])

	// a refresh reads again, and every later reader sees the new answer
	await run(
		Effect.gen(function* () {
			const { runs, query } = yield* counting()
			yield* readQuery(query, { orgId: "org_a" })
			expect(yield* readQuery(query, { orgId: "org_a" }, true)).toEqual({ count: 2 })
			expect(yield* readQuery(query, { orgId: "org_a" })).toEqual({ count: 2 })
			expect(yield* Ref.get(runs)).toBe(2)
		}),
	)

	// another org's args never reuse an answer
	await run(
		Effect.gen(function* () {
			const { runs, query } = yield* counting()
			yield* readQuery(query, { orgId: "org_a" })
			expect(yield* readQuery(query, { orgId: "org_b" })).toEqual({ count: 2 })
			expect(yield* Ref.get(runs)).toBe(2)
		}),
	)

	// a failed preload is left for the page, which reads again
	await run(
		Effect.gen(function* () {
			const { runs, query } = yield* counting(true)
			yield* preloadQuery(query, { orgId: "org_a" }).run
			expect(yield* readQuery(query, { orgId: "org_a" }, true)).toEqual({ count: 2 })
			expect(yield* Ref.get(runs)).toBe(2)
		}),
	)
})

describe("native page preload", () => {
	const orgId = Schema.decodeSync(OrgId)("org_acme")
	const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

	test("a recommendation link warms the list the page reads, for its org", () => {
		const warmed = recommendationPage.native.preload(
			AppRoute.Recommendation({ recommendationKey: "rec_1" }),
			{ context: toNativeContext(context), media: DESKTOP_MEDIA },
			0,
		)
		expect(Arr.map(warmed, (read) => [read.query, read.args])).toEqual([[ListRecommendations, { orgId }]])
	})
})
