import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { Duration, Effect, Fiber, Layer, Logger, Option, References, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Env } from "@maple/backend/platform/Env"
import { BRAND_READ_TIMEOUT, OrgBrandService } from "./OrgBrandService"

const org = Schema.decodeSync(OrgId)("org_a")

const envWith = (safesight: Option.Option<string>) =>
	Layer.mock(Env)({
		MAPLE_AUTH_MODE: "clerk",
		MAPLE_APP_BASE_URL: "https://app.maple.test/",
		MAPLE_SAFESIGHT_APP_BASE_URL: safesight,
	})

const SAFESIGHT = Option.some("https://app.safesight.test")

/** The service over a stubbed Clerk metadata read, counting the reads. */
const withReader = (
	read: Effect.Effect<Option.Option<unknown>>,
	safesight: Option.Option<string> = SAFESIGHT,
) => {
	const reads = { count: 0 }
	const layer = OrgBrandService.withReader(() =>
		Effect.suspend(() => {
			reads.count++
			return read
		}),
	).pipe(Layer.provide(envWith(safesight)))
	return { reads, layer }
}

describe("OrgBrandService.links", () => {
	it.effect("links a Safesight org to Safesight and signs its emails as Safesight", () => {
		const { reads, layer } = withReader(Effect.succeedSome({ brand: "safesight", regions: ["us"] }))
		return Effect.gen(function* () {
			const brands = yield* OrgBrandService
			const links = yield* brands.links(org)
			assert.deepStrictEqual(links, {
				brand: "safesight",
				baseUrl: "https://app.safesight.test",
				fromName: "Safesight",
			})
			yield* brands.links(org)
			assert.strictEqual(reads.count, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("links an org without a brand to Maple, under the deploy's default sender", () => {
		const { layer } = withReader(Effect.succeedSome({ regions: ["us"] }))
		return Effect.gen(function* () {
			const links = yield* (yield* OrgBrandService).links(org)
			assert.deepStrictEqual(links, {
				brand: "maple",
				baseUrl: "https://app.maple.test",
				fromName: undefined,
			})
		}).pipe(Effect.provide(layer))
	})

	it.effect("links to Maple when the read fails", () => {
		const { layer } = withReader(Effect.succeedNone)
		return Effect.gen(function* () {
			const links = yield* (yield* OrgBrandService).links(org)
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
			const brands = yield* OrgBrandService
			const fiber = yield* Effect.forkChild(brands.links(org))
			yield* TestClock.adjust(Duration.sum(BRAND_READ_TIMEOUT, Duration.millis(1)))
			const links = yield* Fiber.join(fiber)
			assert.strictEqual(links.brand, "maple")
			assert.deepStrictEqual(logs, [
				[["The organization's brand read timed out; using Maple"], { orgId: org }],
			])
		}).pipe(Effect.provide(layer), Effect.provideService(Logger.CurrentLoggers, new Set([recorder])))
	})

	it.effect("never reads a brand on a deploy without a Safesight app", () => {
		const { reads, layer } = withReader(Effect.succeedSome({ brand: "safesight" }), Option.none())
		return Effect.gen(function* () {
			const links = yield* (yield* OrgBrandService).links(org)
			assert.strictEqual(links.baseUrl, "https://app.maple.test")
			assert.strictEqual(reads.count, 0)
		}).pipe(Effect.provide(layer))
	})
})
