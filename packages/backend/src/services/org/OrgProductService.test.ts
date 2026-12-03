import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { ProductId, type Products } from "@maple/domain/product"
import { Duration, Effect, Fiber, Layer, Logger, Option, References, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Env } from "@maple/backend/platform/Env"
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
	const layer = OrgProductService.withReader(() =>
		Effect.suspend(() => {
			reads.count++
			return read
		}),
	).pipe(
		Layer.provide(
			Layer.mock(Env)({
				MAPLE_AUTH_MODE: "clerk",
				MAPLE_APP_BASE_URL: "https://app.maple.test/",
				products,
			}),
		),
	)
	return { reads, layer }
}

describe("OrgProductService.links", () => {
	it.effect("links a product's org to its app and signs its emails with its name, reading once", () => {
		const { reads, layer } = withReader(Effect.succeedSome({ product: "acme", regions: ["us"] }))
		return Effect.gen(function* () {
			const service = yield* OrgProductService
			const links = yield* service.links(org)
			assert.deepStrictEqual(links, {
				productId: acme,
				name: "Acme",
				baseUrl: "https://app.acme.test",
				fromName: "Acme Security",
				emailMarkUrl: undefined,
			})
			yield* service.links(org)
			assert.strictEqual(reads.count, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("links an org without a product to Maple, under the deploy's default sender", () => {
		const { layer } = withReader(Effect.succeedSome({ regions: ["us"] }))
		return Effect.gen(function* () {
			const links = yield* (yield* OrgProductService).links(org)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
			assert.strictEqual(links.name, "Maple")
			assert.isUndefined(links.fromName)
		}).pipe(Effect.provide(layer))
	})

	it.effect("links an org naming a product this deploy does not serve to Maple", () => {
		const { layer } = withReader(Effect.succeedSome({ product: "other" }))
		return Effect.gen(function* () {
			const links = yield* (yield* OrgProductService).links(org)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
		}).pipe(Effect.provide(layer))
	})

	it.effect("links to Maple when the read fails", () => {
		const { layer } = withReader(Effect.succeedNone)
		return Effect.gen(function* () {
			const links = yield* (yield* OrgProductService).links(org)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
		}).pipe(Effect.provide(layer))
	})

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

	it.effect("never reads a product on a deploy that serves only Maple", () => {
		const { reads, layer } = withReader(Effect.succeedSome({ product: "acme" }), [])
		return Effect.gen(function* () {
			const links = yield* (yield* OrgProductService).links(org)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
			assert.strictEqual(reads.count, 0)
		}).pipe(Effect.provide(layer))
	})
})
