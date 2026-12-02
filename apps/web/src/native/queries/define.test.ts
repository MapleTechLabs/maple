// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OrgId } from "@maple/domain"
import { requestKey } from "@maple/views/data/request-key"
import { Query } from "@effect/ui"
import { Array as Arr, Effect, Layer, Option, Ref, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { ReadCache, readThrough } from "../../data/read-cache"
import { DESKTOP_MEDIA, toNativeContext } from "../context"
import { page as recommendationPage } from "../pages/recommendations"
import type { PageContext } from "../page-context"
import { AppRoute } from "../../route"
import { cachedRead } from "./define"
import { recommendationsRead } from "./recommendations"

const Count = Schema.Struct({ count: Schema.Number })
type Args = { readonly orgId: string }

class CountThings extends Query.Service<CountThings>()("test/CountThings", {
	args: { orgId: Schema.String },
	success: Count,
	staleTime: "1 minute",
}) {}

/** A cached read whose load counts its runs and answers with the run number. */
const counting = Effect.map(Ref.make(0), (runs) => ({
	runs,
	read: cachedRead({
		operation: "countThings",
		idleTtlMs: 30_000,
		schema: Count,
		orgId: ({ orgId }: Args) => orgId,
		input: () => ({}),
		load: () =>
			Effect.map(
				Ref.updateAndGet(runs, (n) => n + 1),
				(count) => ({ count }),
			),
	}),
}))

/** One app `ReadCache` (shared by every page) and one island's Effect UI cache over it. */
const run = <A, E>(
	body: (
		setup: Effect.Success<typeof counting>,
	) => Effect.Effect<A, E, CountThings | Query.Cache | ReadCache>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const setup = yield* counting
			return yield* body(setup).pipe(
				Effect.provide(Layer.merge(CountThings.toLayer(setup.read.fetcher), Query.layer())),
			)
		}).pipe(Effect.provide(ReadCache.layer)),
	)

const foldkitKey = (orgId: string) => requestKey(orgId, "countThings", {})

describe("cachedRead", () => {
	test("a link's preload answers the native page's first fetch", () =>
		run(({ runs, read }) =>
			Effect.gen(function* () {
				yield* read.preload({ orgId: "org_a" }).run
				expect(yield* CountThings.get({ orgId: "org_a" })).toEqual({ count: 1 })
				expect(yield* Ref.get(runs)).toBe(1)
			}),
		))

	test("a Foldkit page's read under the same request key answers the native query", () =>
		run(({ runs }) =>
			Effect.gen(function* () {
				yield* readThrough(
					{ key: foldkitKey("org_a"), idleTtlMs: 30_000, schema: Count },
					Effect.succeed({ count: 42 }),
				)
				expect(yield* CountThings.get({ orgId: "org_a" })).toEqual({ count: 42 })
				expect(yield* Ref.get(runs)).toBe(0)
			}),
		))

	test("an invalidated query reads again and refreshes the answer other pages see", () =>
		run(({ runs }) =>
			Effect.gen(function* () {
				expect(yield* CountThings.get({ orgId: "org_a" })).toEqual({ count: 1 })
				yield* CountThings.invalidate({ orgId: "org_a" })
				expect(yield* CountThings.get({ orgId: "org_a" })).toEqual({ count: 2 })
				expect(yield* Ref.get(runs)).toBe(2)
				const cache = yield* ReadCache
				expect(yield* cache.peek(foldkitKey("org_a"), Count)).toEqual(Option.some({ count: 2 }))
			}),
		))

	test("another org's args never reuse an answer", () =>
		run(({ runs }) =>
			Effect.gen(function* () {
				yield* CountThings.get({ orgId: "org_a" })
				expect(yield* CountThings.get({ orgId: "org_b" })).toEqual({ count: 2 })
				expect(yield* Ref.get(runs)).toBe(2)
			}),
		))
})

describe("native page preload", () => {
	const orgId = Schema.decodeSync(OrgId)("org_acme")
	const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
	const preloaded = () =>
		recommendationPage.native.preload(
			AppRoute.Recommendation({ recommendationKey: "rec_1" }),
			{ context: toNativeContext(context), media: DESKTOP_MEDIA },
			0,
		)

	test("a recommendation link warms the list the page reads", () => {
		expect(Arr.map(preloaded(), (preload) => preload.key)).toEqual([recommendationsRead.keyOf({ orgId })])
	})
})
