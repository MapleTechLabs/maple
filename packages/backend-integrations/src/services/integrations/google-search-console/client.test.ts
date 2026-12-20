import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Array as Arr } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { listSites } from "./client"

/** A fake Google answering every request with `respond`. */
const fakeGoogle = (respond: (request: VendorFake.VendorFakeRequest) => Response) => {
	const fake = VendorFake.make({ routes: [{ respond }] })
	return { fake, layer: Layer.merge(FetchHttpClient.layer, fake.layer) }
}

describe("Search Console client", () => {
	it.effect("lists the account's properties with their permission level", () =>
		Effect.gen(function* () {
			{
				const google = fakeGoogle(() =>
					VendorFake.json({
						siteEntry: [
							{ siteUrl: "sc-domain:acme.dev", permissionLevel: "siteOwner" },
							{ siteUrl: "https://blog.acme.dev/", permissionLevel: "siteFullUser" },
						],
					}),
				)
				yield* Effect.gen(function* () {
					const sites = yield* listSites(yield* HttpClient.HttpClient, "token-1")
					assert.deepStrictEqual(
						Arr.map(sites, (site) => site.siteUrl),
						["sc-domain:acme.dev", "https://blog.acme.dev/"],
					)
					assert.strictEqual(
						google.fake.calls[0]?.url.href,
						"https://www.googleapis.com/webmasters/v3/sites",
					)
					assert.strictEqual(google.fake.calls[0]?.authorization, "Bearer token-1")
				}).pipe(Effect.provide(google.layer))
			}
			{
				// reads an account with no properties as an empty list
				const google = fakeGoogle(() => VendorFake.json({}))
				yield* Effect.gen(function* () {
					assert.deepStrictEqual(yield* listSites(yield* HttpClient.HttpClient, "token-1"), [])
				}).pipe(Effect.provide(google.layer))
			}
			{
				// fails a 401 as a rejected token so the caller can refresh
				const google = fakeGoogle(() => VendorFake.json({ error: { code: 401 } }, 401))
				yield* Effect.gen(function* () {
					const error = yield* listSites(yield* HttpClient.HttpClient, "stale").pipe(Effect.flip)
					assert.strictEqual(
						error._tag,
						"@maple/backend/integrations/SearchConsoleTokenRejectedError",
					)
				}).pipe(Effect.provide(google.layer))
			}
		}),
	)

	// `kind` decides whether the alerting worker treats the failure as Google's, not ours.
	it.effect.each([
		[429, "rate_limited"],
		[503, "upstream"],
	] as const)("fails a %s answer as an API error carrying the status and kind %s", ([status, kind]) => {
		const google = fakeGoogle(() => VendorFake.json({ error: { code: status } }, status))
		return Effect.gen(function* () {
			// 5xx answers are retried on a backoff; `elapsing` runs it out on the test clock.
			const error = yield* Effect.flip(
				VendorFake.elapsing(listSites(yield* HttpClient.HttpClient, "token-1")),
			)
			assert.strictEqual(error._tag, "@maple/backend/integrations/SearchConsoleApiError")
			if (error._tag !== "@maple/backend/integrations/SearchConsoleApiError") return
			assert.strictEqual(error.status, status)
			assert.strictEqual(error.kind, kind)
		}).pipe(Effect.provide(google.layer))
	})
})
