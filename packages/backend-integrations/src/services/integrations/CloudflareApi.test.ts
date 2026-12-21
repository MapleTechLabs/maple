import { assert, describe, it } from "@effect/vitest"
import { Number as Num, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { listWorkerScripts, listZones } from "./CloudflareApi"

const httpLayer = (fake: VendorFake.VendorFake) => FetchHttpClient.layer.pipe(Layer.provide(fake.layer))

const BASE = "https://cf.test/client/v4"

const envelope = (result: unknown, resultInfo?: Readonly<Record<string, number>>) =>
	VendorFake.json({
		success: true,
		errors: [],
		messages: [],
		result,
		...Option.match(Option.fromUndefinedOr(resultInfo), {
			onNone: () => undefined,
			onSome: (resultInfo) => ({ result_info: resultInfo }),
		}),
	})

const refused = (status: number, code: number, message: string) =>
	VendorFake.json({ success: false, errors: [{ code, message }], messages: [], result: null }, status)

const zone = (index: number) => ({ id: `zone-${index}`, name: `z${index}.example.com`, status: "active" })

describe("Cloudflare API access", () => {
	it.effect("pages zones until total_count and reports a listing past the cap as truncated", () =>
		Effect.gen(function* () {
			const total = 260
			const fake = VendorFake.make({
				routes: [
					{
						path: "/client/v4/zones",
						respond: (request) => {
							const page = Number(request.search.get("page"))
							const start = (page - 1) * 50
							const count = Num.ReducerMax.combine(0, Num.ReducerMin.combine(50, total - start))
							return envelope(
								Array.from({ length: count }, (_, index) => zone(start + index)),
								{ page, per_page: 50, count, total_count: total },
							)
						},
					},
				],
			})
			const zones = yield* listZones("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake)))
			assert.lengthOf(zones.items, 200)
			assert.isTrue(zones.truncated)
			// Five pages hold the 201st zone; the sixth is never asked for.
			assert.lengthOf(fake.calls, 5)
			assert.strictEqual(fake.calls[0]?.search.get("account.id"), "acc_1")
			assert.strictEqual(fake.calls[0]?.authorization, "Bearer token")
		}),
	)

	it.effect("fails a success envelope with no result instead of reading it as empty", () =>
		Effect.gen(function* () {
			const fake = VendorFake.make({
				routes: [
					{
						path: "/client/v4/accounts/acc_1/workers/scripts",
						respond: () => VendorFake.json({ success: true, errors: [], messages: [] }),
					},
				],
			})
			const error = yield* Effect.flip(
				listWorkerScripts("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake))),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsUpstreamError")
		}),
	)

	it.effect("retries an 'Authentication error' blip and succeeds", () =>
		Effect.gen(function* () {
			let attempts = 0
			const fake = VendorFake.make({
				routes: [
					{
						path: "/client/v4/accounts/acc_1/workers/scripts",
						respond: () => {
							attempts += 1
							// Five blips in a row still recover, as they did under the SDK's 8 retries.
							return attempts <= 5
								? refused(400, 10000, "Authentication error")
								: envelope([{ id: "api" }])
						},
					},
				],
			})
			const scripts = yield* VendorFake.elapsing(
				listWorkerScripts("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake))),
			)
			assert.deepStrictEqual(scripts.items, ["api"])
			assert.lengthOf(fake.calls, 6)
		}),
	)

	it.effect("retries an auth blip in a 200 envelope with no result, then succeeds", () =>
		Effect.gen(function* () {
			let attempts = 0
			const fake = VendorFake.make({
				routes: [
					{
						path: "/client/v4/accounts/acc_1/workers/scripts",
						respond: () => {
							attempts += 1
							return attempts === 1
								? VendorFake.json({
										success: false,
										errors: [{ code: 10000, message: "Authentication error" }],
										messages: [],
									})
								: envelope([{ id: "api" }])
						},
					},
				],
			})
			const scripts = yield* VendorFake.elapsing(
				listWorkerScripts("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake))),
			)
			assert.deepStrictEqual(scripts.items, ["api"])
			assert.lengthOf(fake.calls, 2)
		}),
	)

	it.effect("reads an auth code in a 200 envelope with no result as a revoked token", () =>
		Effect.gen(function* () {
			const fake = VendorFake.make({
				routes: [
					{
						respond: () =>
							VendorFake.json({
								success: false,
								errors: [{ code: 9109, message: "Invalid access token" }],
								messages: [],
							}),
					},
				],
			})
			const error = yield* Effect.flip(
				listZones("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake))),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsRevokedError")
			assert.lengthOf(fake.calls, 1)
		}),
	)

	it.effect("reads an auth code in a 400 envelope as a revoked token, without retrying", () =>
		Effect.gen(function* () {
			const fake = VendorFake.make({
				routes: [{ respond: () => refused(400, 9109, "Invalid access token") }],
			})
			const error = yield* Effect.flip(
				listZones("token", "acc_1", BASE).pipe(Effect.provide(httpLayer(fake))),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsRevokedError")
			assert.lengthOf(fake.calls, 1)
		}),
	)
})
