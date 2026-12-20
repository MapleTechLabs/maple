import { describe, expect, it } from "vitest"
import { Effect, Layer, Result, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { makeJwksCache, MIN_REFETCH_MS } from "./jwks.ts"
import {
	AUD,
	certsServer,
	certsUrl,
	CONFIG,
	encodeJson,
	generate,
	goodClaims,
	NOW_MS,
	NOW_S,
	publicJwk,
	sign,
	TEAM,
} from "./testing/access-test-support.ts"
import { isAllowedEmail, verifyAccessJwt } from "./verify.ts"

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			return yield* Effect.result(effect)
		}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
	)

const reasonOf = <A, E extends { readonly reason: string }>(result: Result.Result<A, E>) =>
	Result.isFailure(result) ? result.failure.reason : "accepted"

describe("verifyAccessJwt", async () => {
	const keyA = await generate()
	const keyB = await generate()
	const jwkA = await publicJwk(keyA, "kid-a")
	const jwkB = await publicJwk(keyB, "kid-b")
	const header = { alg: "RS256", kid: "kid-a", typ: "JWT" }

	const verifyOnce = async (token: string | undefined) => {
		const server = certsServer(() => [jwkA])
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* verifyAccessJwt(cache, CONFIG, token)
			}),
			server.layer,
		)
		return reasonOf(result)
	}

	it("accepts a valid token and returns the email", async () => {
		const token = await sign(keyA, goodClaims({ email: "Staff@Maple.dev" }), header)
		const server = certsServer(() => [jwkA])
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* verifyAccessJwt(cache, CONFIG, token)
			}),
			server.layer,
		)
		expect(Result.isSuccess(result) && result.success).toEqual({ email: "staff@maple.dev" })
		expect(server.state.urls).toEqual([certsUrl(TEAM)])
	})

	it("accepts a string aud", async () => {
		expect(await verifyOnce(await sign(keyA, goodClaims({ aud: AUD }), header))).toBe("accepted")
	})

	it("refuses a missing or blank header", async () => {
		expect(await verifyOnce(undefined)).toBe("missing")
		expect(await verifyOnce("  ")).toBe("missing")
	})

	it("refuses malformed tokens", async () => {
		expect(await verifyOnce("not-a-jwt")).toBe("malformed")
		expect(await verifyOnce("a.b.c")).toBe("malformed")
		const good = await sign(keyA, goodClaims(), header)
		expect(await verifyOnce(`${good}.extra`)).toBe("malformed")
		expect(await verifyOnce(await sign(keyA, goodClaims(), { alg: "RS256" }))).toBe("malformed")
	})

	it("refuses alg none and HS256", async () => {
		const none = `${encodeJson({ alg: "none", kid: "kid-a" })}.${encodeJson(goodClaims())}.`
		expect(await verifyOnce(none)).toBe("algorithm")
		const noneNoSig = `${encodeJson({ alg: "none", kid: "kid-a" })}.${encodeJson(goodClaims())}.x`
		expect(await verifyOnce(noneNoSig)).toBe("algorithm")
		expect(await verifyOnce(await sign(keyA, goodClaims(), { alg: "HS256", kid: "kid-a" }))).toBe(
			"algorithm",
		)
	})

	it("refuses an expired token, allowing the skew", async () => {
		expect(await verifyOnce(await sign(keyA, goodClaims({ exp: NOW_S - 61 }), header))).toBe("expired")
		expect(await verifyOnce(await sign(keyA, goodClaims({ exp: NOW_S - 30 }), header))).toBe("accepted")
	})

	it("refuses a token that is not valid yet", async () => {
		expect(await verifyOnce(await sign(keyA, goodClaims({ nbf: NOW_S + 120 }), header))).toBe(
			"not_yet_valid",
		)
	})

	it("refuses the wrong audience", async () => {
		expect(await verifyOnce(await sign(keyA, goodClaims({ aud: ["other-app"] }), header))).toBe(
			"audience",
		)
		expect(await verifyOnce(await sign(keyA, goodClaims({ aud: [] }), header))).toBe("audience")
	})

	it("refuses the wrong issuer", async () => {
		expect(
			await verifyOnce(
				await sign(keyA, goodClaims({ iss: "https://evil.cloudflareaccess.com" }), header),
			),
		).toBe("issuer")
		expect(await verifyOnce(await sign(keyA, goodClaims({ iss: TEAM }), header))).toBe("issuer")
	})

	it("refuses an email outside maple.dev, and a token without one", async () => {
		expect(await verifyOnce(await sign(keyA, goodClaims({ email: "x@gmail.com" }), header))).toBe("email")
		expect(await verifyOnce(await sign(keyA, goodClaims({ email: "x@notmaple.dev" }), header))).toBe(
			"email",
		)
		expect(
			await verifyOnce(await sign(keyA, goodClaims({ email: "x@maple.dev.evil.com" }), header)),
		).toBe("email")
		expect(await verifyOnce(await sign(keyA, goodClaims({ email: undefined }), header))).toBe("email")
	})

	it("refuses a signature from another key under a known kid", async () => {
		expect(await verifyOnce(await sign(keyB, goodClaims(), header))).toBe("signature")
	})

	it("refuses a tampered payload", async () => {
		const token = await sign(keyA, goodClaims(), header)
		const [h, , s] = Str.split(".")(token)
		const forged = `${h}.${encodeJson(goodClaims({ email: "attacker@maple.dev", exp: NOW_S + 999_999 }))}.${s}`
		expect(await verifyOnce(forged)).toBe("signature")
	})

	it("refetches once for an unknown kid, rate limited, and accepts the rotated key", async () => {
		let served: ReadonlyArray<unknown> = [jwkA]
		const server = certsServer(() => served)
		const tokenA = await sign(keyA, goodClaims(), header)
		const tokenB = await sign(keyB, goodClaims(), { alg: "RS256", kid: "kid-b" })
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				const first = yield* Effect.result(verifyAccessJwt(cache, CONFIG, tokenA))
				const cachedHit = yield* Effect.result(verifyAccessJwt(cache, CONFIG, tokenA))
				served = [jwkA, jwkB]
				// Inside the refetch interval an unknown kid does not reach the certs endpoint.
				const tooSoon = yield* Effect.result(verifyAccessJwt(cache, CONFIG, tokenB))
				const fetchesBefore = server.state.fetches
				yield* TestClock.adjust(MIN_REFETCH_MS + 1)
				const rotated = yield* Effect.result(verifyAccessJwt(cache, CONFIG, tokenB))
				return { first, cachedHit, tooSoon, fetchesBefore, rotated }
			}),
			server.layer,
		)
		expect(Result.isSuccess(result)).toBe(true)
		if (Result.isFailure(result)) return
		const { first, cachedHit, tooSoon, fetchesBefore, rotated } = result.success
		expect(reasonOf(first)).toBe("accepted")
		expect(reasonOf(cachedHit)).toBe("accepted")
		expect(reasonOf(tooSoon)).toBe("unknown_key")
		expect(fetchesBefore).toBe(1)
		expect(reasonOf(rotated)).toBe("accepted")
		expect(server.state.fetches).toBe(2)
	})

	it("refuses an unknown kid the team never signs with", async () => {
		expect(await verifyOnce(await sign(keyB, goodClaims(), { alg: "RS256", kid: "kid-z" }))).toBe(
			"unknown_key",
		)
	})

	it("fails closed when the certs endpoint is down", async () => {
		const down = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make((request) =>
				Effect.succeed(HttpClientResponse.fromWeb(request, new Response("nope", { status: 503 }))),
			),
		)
		const token = await sign(keyA, goodClaims(), header)
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* verifyAccessJwt(cache, CONFIG, token)
			}),
			down,
		)
		expect(reasonOf(result)).toBe("jwks_unavailable")
	})

	it("refuses when the configured aud is empty", async () => {
		const server = certsServer(() => [jwkA])
		const token = await sign(keyA, goodClaims({ aud: [""] }), header)
		const result = await run(
			Effect.gen(function* () {
				const cache = yield* makeJwksCache
				return yield* verifyAccessJwt(cache, { teamDomain: TEAM, aud: "" }, token)
			}),
			server.layer,
		)
		expect(reasonOf(result)).toBe("audience")
	})
})

describe("isAllowedEmail", () => {
	it("needs exactly the maple.dev domain", () => {
		expect(isAllowedEmail("a@maple.dev")).toBe(true)
		expect(isAllowedEmail("A@MAPLE.DEV")).toBe(true)
		expect(isAllowedEmail("@maple.dev")).toBe(false)
		expect(isAllowedEmail("a@b@maple.dev")).toBe(false)
		expect(isAllowedEmail("a@sub.maple.dev")).toBe(false)
		expect(isAllowedEmail("maple.dev")).toBe(false)
	})
})
