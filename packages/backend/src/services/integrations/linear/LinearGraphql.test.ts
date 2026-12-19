import { assert, it } from "@effect/vitest"
import { Number as Num, Effect, Layer, Array as Arr, String as Str } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { isNotFound, linearGraphql } from "./LinearGraphql"

const QUERY = "query MapleIssue($id: String!) { issue(id: $id) { id } }"

/** Answers with `replies` in turn, the last one for good. */
const linear = (replies: ReadonlyArray<() => Response>) => {
	let served = 0
	const fake = VendorFake.make({
		routes: [
			{
				path: "/graphql",
				respond: () => {
					const reply = replies[Num.ReducerMin.combine(served, replies.length - 1)]
					served++
					return reply?.()
				},
			},
		],
	})
	return { fake, layer: Layer.merge(FetchHttpClient.layer, fake.layer) }
}

const send = (query: string, name: string) =>
	Effect.gen(function* () {
		return yield* linearGraphql(yield* HttpClient.HttpClient, "lin-token", name, query)
	})

it.effect("linearGraphql", () =>
	Effect.gen(function* () {
		{
			// sends a query again after a passing 5xx
			const server = linear([
				() => VendorFake.text("bad gateway", 502),
				() => VendorFake.json({ data: { issue: { id: "i1" } } }),
			])
			yield* Effect.gen(function* () {
				const result = yield* VendorFake.elapsing(send(QUERY, "MapleIssue"))
				assert.deepStrictEqual(result, { data: { issue: { id: "i1" } }, errors: [] })
				assert.strictEqual(server.fake.calls.length, 2)
				assert.strictEqual(server.fake.calls[0]?.authorization, "Bearer lin-token")
			}).pipe(Effect.provide(server.layer))
		}
		{
			// keeps the not-found answer when five long errors would not fit the kit's cut together
			const long = Str.repeat(400)("y")
			const server = linear([
				() =>
					VendorFake.json(
						{
							data: null,
							errors: [
								{
									message: `Could not find referenced Issue ${long}`,
									extensions: { code: "ENTITY_NOT_FOUND", userPresentableMessage: long },
								},
								...Arr.map(Arr.range(1, 4), () => ({
									message: long,
									extensions: { code: "INPUT_ERROR", userPresentableMessage: long },
								})),
							],
						},
						400,
					),
			])
			yield* Effect.gen(function* () {
				const result = yield* send(QUERY, "MapleIssue")
				assert.isTrue(Arr.some(result.errors, isNotFound))
			}).pipe(Effect.provide(server.layer))
		}
		{
			// fails a rejected token as revoked, whatever status carries it
			const server = linear([
				() =>
					VendorFake.json(
						{
							errors: [
								{
									message: "Authentication required, not authenticated",
									extensions: { code: "AUTHENTICATION_ERROR" },
								},
							],
						},
						400,
					),
			])
			yield* Effect.gen(function* () {
				const error = yield* send(QUERY, "MapleIssue").pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsRevokedError")
			}).pipe(Effect.provide(server.layer))
		}
	}),
)
