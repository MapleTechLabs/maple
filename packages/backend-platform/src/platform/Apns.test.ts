import { generateKeyPairSync } from "node:crypto"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { ApnsPrivateKey } from "@maple/infra/secrets"
import { Env } from "./Env"
import { ApnsClient, ApnsError, makeSingleFlightTokenCache } from "./Apns"

describe("makeSingleFlightTokenCache", () => {
	it.live("many concurrent reads on a cold cache mint exactly once", () =>
		Effect.gen(function* () {
			let mints = 0
			// The mint suspends (as the real ECDSA sign does), so without
			// single-flight every concurrent fiber would observe the empty cache
			// and mint its own token.
			const mint = Effect.gen(function* () {
				mints += 1
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
				return `token-${mints}`
			})
			const currentToken = yield* makeSingleFlightTokenCache(60_000, mint)
			const tokens = yield* Effect.all(
				Array.from({ length: 8 }, () => currentToken),
				{ concurrency: "unbounded" },
			)
			assert.strictEqual(mints, 1)
			assert.deepStrictEqual(
				tokens,
				Array.from({ length: 8 }, () => "token-1"),
			)
		}),
	)

	it.live("mints again only after the TTL expires", () =>
		Effect.gen(function* () {
			let mints = 0
			const mint = Effect.sync(() => {
				mints += 1
				return `token-${mints}`
			})
			const currentToken = yield* makeSingleFlightTokenCache(10, mint)
			assert.strictEqual(yield* currentToken, "token-1")
			assert.strictEqual(yield* currentToken, "token-1")
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 15)))
			assert.strictEqual(yield* currentToken, "token-2")
			assert.strictEqual(mints, 2)
		}),
	)
})

describe("ApnsClient.dispatch", () => {
	const PRIVATE_KEY_PEM = generateKeyPairSync("ec", {
		namedCurve: "P-256",
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	}).privateKey

	const makeClientLayer = (httpClient: HttpClient.HttpClient) =>
		Layer.effect(ApnsClient, ApnsClient.make).pipe(
			Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
			Layer.provide(Layer.succeed(ApnsPrivateKey, Option.some(Redacted.make(PRIVATE_KEY_PEM)))),
			Layer.provide(
				Env.layer.pipe(
					Layer.provideMerge(
						ConfigProvider.layer(
							ConfigProvider.fromUnknown({
								TINYBIRD_HOST: "https://api.tinybird.co",
								TINYBIRD_TOKEN: "test-token",
								MAPLE_AUTH_MODE: "self_hosted",
								MAPLE_ROOT_PASSWORD: "test-root-password",
								MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
								MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
								APNS_TEAM_ID: "TEAM123456",
								APNS_KEY_ID: "KEY1234567",
							}),
						),
					),
				),
			),
		)

	it.effect("URL-encodes the push token in the APNs request path", () => {
		const seenUrls: Array<string> = []
		const httpClient = HttpClient.make((request) =>
			Effect.sync(() => {
				seenUrls.push(request.url)
				return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))
			}),
		)
		return Effect.gen(function* () {
			const client = yield* ApnsClient
			const result = yield* client.send({
				deviceToken: "../evil?x=1",
				environment: "sandbox",
				bundleId: "com.maple.mobile",
				alert: { title: "Hi", body: "Body" },
				data: {},
			})
			assert.strictEqual(result.outcome, "sent")
			assert.deepStrictEqual(seenUrls, [
				"https://api.sandbox.push.apple.com/3/device/..%2Fevil%3Fx%3D1",
			])
		}).pipe(Effect.provide(makeClientLayer(httpClient)))
	})

	it.effect("times out a hanging APNs request after 10 seconds", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>()
			const httpClient = HttpClient.make(() =>
				Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
			)
			const client = yield* ApnsClient.pipe(Effect.provide(makeClientLayer(httpClient)))
			const fiber = yield* client
				.send({
					deviceToken: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
					environment: "production",
					bundleId: "com.maple.mobile",
					alert: { title: "Hi", body: "Body" },
					data: {},
				})
				.pipe(Effect.forkChild)
			yield* Deferred.await(started)
			yield* TestClock.adjust("10 seconds")
			const exit = yield* Fiber.await(fiber)
			assert.isTrue(Exit.isFailure(exit))
			assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(exit)), ApnsError)
		}),
	)
})
