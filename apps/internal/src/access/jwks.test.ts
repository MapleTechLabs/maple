import { Array as Arr, Effect, Fiber, Layer, Result } from "effect"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { JWKS_GRACE_MS, JWKS_TTL_MS, makeJwksCache, MIN_REFETCH_MS } from "./jwks.ts"
import {
	certsServer,
	CONFIG,
	generate,
	goodClaims,
	NOW_MS,
	publicJwk,
	sign,
} from "./testing/access-test-support.ts"
import { verifyAccessJwt } from "./verify.ts"

const header = { alg: "RS256", kid: "kid-a", typ: "JWT" }

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			return yield* effect
		}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
	)

const reasonOf = <A, E extends { readonly reason: string }>(result: Result.Result<A, E>) =>
	Result.isFailure(result) ? result.failure.reason : "accepted"

describe("JWKS cache", async () => {
	const keyA = await generate()
	const jwkA = await publicJwk(keyA, "kid-a")
	const token = await sign(keyA, goodClaims(), header)

	it("shares one certs fetch between concurrent cold requests", async () => {
		const server = certsServer(() => [jwkA])
		const results = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* Effect.all(
					Arr.replicate(Effect.result(verifyAccessJwt(cache, CONFIG, token)), 6),
					{ concurrency: "unbounded" },
				)
			}),
			server.layer,
		)
		expect(Arr.map(results, reasonOf)).toEqual(Arr.replicate("accepted", 6))
		expect(server.state.fetches).toBe(1)
	})

	it("skips a key that does not import and keeps the rest of the set", async () => {
		const broken = { kty: "RSA", kid: "kid-broken", n: "AAAA", e: "!!" }
		const server = certsServer(() => [broken, jwkA])
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* Effect.result(verifyAccessJwt(cache, CONFIG, token))
			}),
			server.layer,
		)
		expect(reasonOf(result)).toBe("accepted")
	})

	it("serves cached keys for the grace period while refetches fail, then fails closed", async () => {
		let status = 200
		const server = certsServer(
			() => [jwkA],
			() => status,
		)
		// Tokens that outlive the clock moves below, so only the keys decide.
		const longToken = await sign(
			keyA,
			goodClaims({ exp: Math.floor(NOW_MS / 1000) + 7 * 86_400 }),
			header,
		)
		const outcome = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				const verify = Effect.result(verifyAccessJwt(cache, CONFIG, longToken))
				const first = yield* verify
				status = 503
				yield* TestClock.adjust(JWKS_TTL_MS + 1)
				const inGrace = yield* verify
				yield* TestClock.adjust(MIN_REFETCH_MS + 1)
				const stillInGrace = yield* verify
				yield* TestClock.adjust(JWKS_GRACE_MS)
				const pastGrace = yield* verify
				return { first, inGrace, stillInGrace, pastGrace }
			}),
			server.layer,
		)
		expect(reasonOf(outcome.first)).toBe("accepted")
		expect(reasonOf(outcome.inGrace)).toBe("accepted")
		expect(reasonOf(outcome.stillInGrace)).toBe("accepted")
		expect(reasonOf(outcome.pastGrace)).toBe("jwks_unavailable")
		expect(server.state.fetches).toBe(4)
	})

	it("gives up on a certs endpoint that never answers", async () => {
		const hanging = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make(() => Effect.never),
		)
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				const fiber = yield* Effect.forkChild(Effect.result(verifyAccessJwt(cache, CONFIG, token)))
				yield* TestClock.adjust("6 seconds")
				return yield* Fiber.join(fiber)
			}),
			hanging,
		)
		expect(reasonOf(result)).toBe("jwks_unavailable")
	})
})
