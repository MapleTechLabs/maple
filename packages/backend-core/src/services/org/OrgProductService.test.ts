import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { ProductId, type Products } from "@maple/domain/product"
import { Duration, Effect, Fiber, Logger, Option, References, Schema } from "effect"
import { TestClock } from "effect/testing"
import { PRODUCT_READ_TIMEOUT, OrgProductService } from "./OrgProductService"

const org = Schema.decodeSync(OrgId)("org_a")
const acme = Schema.decodeSync(ProductId)("acme")

const ACME: Products = [
	{
		id: acme,
		name: "Acme",
		appUrl: "https://app.acme.test/",
		emailFromName: "Acme Security",
		planIds: ["acme_team"],
	},
]

/** The service over a stubbed Clerk metadata read, counting the reads. */
const withReader = (read: Effect.Effect<Option.Option<unknown>>, products: Products = ACME) => {
	const reads = { count: 0 }
	const layer = OrgProductService.withReader(
		() =>
			Effect.suspend(() => {
				reads.count++
				return read
			}),
		{ MAPLE_APP_BASE_URL: "https://app.maple.test/", products },
	)
	return { reads, layer }
}

describe("OrgProductService.links", () => {
	it.effect("links a product's org to its app and signs its emails with its name, reading once", () =>
		Effect.gen(function* () {
			{
				const { reads, layer } = withReader(Effect.succeedSome({ product: "acme", regions: ["us"] }))
				yield* Effect.gen(function* () {
					const service = yield* OrgProductService
					const links = yield* service.links(org)
					assert.deepStrictEqual(links, {
						productId: acme,
						name: "Acme",
						baseUrl: "https://app.acme.test",
						fromName: "Acme Security",
						emailMarkUrl: undefined,
					})
					const delivery = yield* service.deliveryLinks(org)
					assert.strictEqual(
						delivery.rebase("https://app.maple.test/alerts?view=open#row"),
						"https://app.acme.test/alerts?view=open#row",
					)
					assert.strictEqual(
						delivery.rebase("https://app.maple.test.other/"),
						"https://app.maple.test.other/",
					)
					assert.strictEqual(reads.count, 1)
				}).pipe(Effect.provide(layer))
			}
			{
				// links an org without a product to Maple, under the deploy's default sender
				const { layer } = withReader(Effect.succeedSome({ regions: ["us"] }))
				yield* Effect.gen(function* () {
					const links = yield* (yield* OrgProductService).links(org)
					assert.strictEqual(links.baseUrl, "https://app.maple.test")
					assert.strictEqual(links.name, "Maple")
					assert.isUndefined(links.fromName)
				}).pipe(Effect.provide(layer))
			}
			{
				// links an org naming a product this deploy does not serve to Maple
				const { layer } = withReader(Effect.succeedSome({ product: "other" }))
				yield* Effect.gen(function* () {
					const links = yield* (yield* OrgProductService).links(org)
					assert.strictEqual(links.baseUrl, "https://app.maple.test")
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("gives up on a slow read, links to Maple, and logs the timeout with the org", () => {
		const { layer } = withReader(Effect.never)
		const logs: Array<readonly [unknown, Readonly<Record<string, unknown>>]> = []
		const recorder = Logger.make(({ fiber, message }) => {
			logs.push([message, fiber.getRef(References.CurrentLogAnnotations)])
		})
		return Effect.gen(function* () {
			const service = yield* OrgProductService
			const fiber = yield* Effect.forkChild(service.links(org))
			yield* TestClock.adjust(Duration.sum(PRODUCT_READ_TIMEOUT, Duration.millis(1)))
			const links = yield* Fiber.join(fiber)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
			assert.deepStrictEqual(logs, [
				[["The organization's product read timed out; using Maple"], { orgId: org }],
			])
		}).pipe(Effect.provide(layer), Effect.provideService(Logger.CurrentLoggers, new Set([recorder])))
	})
})
