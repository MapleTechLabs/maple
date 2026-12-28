import { assert, beforeAll, it } from "@effect/vitest"
import { Array as Arr, Deferred, Effect, Fiber, Layer, Result, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { base64url } from "@maple/backend-platform/jwt"
import { type GoogleKeys, googleKeysOf, GooglePushTokens, verifyGooglePushToken } from "./security-push"

const ENDPOINT = "https://api.maple.test/api/integrations/gcp/security/0d3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80"
const ACCOUNT = "maple-push-0d3c6f1e6b8f4e6b9a1@acme-prod.iam.gserviceaccount.com"
const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0)
const NOW = NOW_MS / 1000

const RSA = {
	name: "RSASSA-PKCS1-v1_5",
	modulusLength: 2048,
	publicExponent: new Uint8Array([1, 0, 1]),
	hash: "SHA-256",
}

let signingKey: CryptoKey
let otherKey: CryptoKey
let keys: GoogleKeys
let certs: string

beforeAll(async () => {
	const pair = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])
	const other = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])
	signingKey = pair.privateKey
	otherKey = other.privateKey
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey)
	// Google's certs endpoint answers a JWK set; entries that are not RSA keys are skipped.
	const published = {
		keys: [
			{ ...jwk, kid: "google-1", alg: "RS256", use: "sig" },
			{ kty: "EC", kid: "x" },
		],
	}
	keys = googleKeysOf(published)
	certs = JSON.stringify(published)
})

const sign = async (
	claims: Record<string, unknown>,
	options: { readonly kid?: string; readonly key?: CryptoKey } = {},
) => {
	const header = base64url(JSON.stringify({ alg: "RS256", kid: options.kid ?? "google-1", typ: "JWT" }))
	const payload = base64url(JSON.stringify(claims))
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		options.key ?? signingKey,
		new TextEncoder().encode(`${header}.${payload}`),
	)
	return `${header}.${payload}.${base64url(signature)}`
}

const claims = (overrides: Record<string, unknown> = {}) => ({
	iss: "https://accounts.google.com",
	aud: ENDPOINT,
	email: ACCOUNT,
	email_verified: true,
	iat: NOW - 10,
	exp: NOW + 3590,
	...overrides,
})

const reasonOf = (token: string) =>
	Effect.map(
		Effect.result(verifyGooglePushToken(token, keys, { audience: ENDPOINT, email: ACCOUNT }, NOW_MS)),
		(result) => (Result.isSuccess(result) ? "accepted" : result.failure.reason),
	)

it.effect("verifyGooglePushToken", () =>
	Effect.gen(function* () {
		// accepts the connector's subscription signing for its endpoint
		assert.strictEqual(yield* reasonOf(yield* Effect.promise(() => sign(claims()))), "accepted")

		// refuses a token for another endpoint, another account, or past its lifetime
		const reasons = yield* Effect.forEach(
			[
				claims({ aud: `${ENDPOINT}x` }),
				claims({ email: "attacker@evil.iam.gserviceaccount.com" }),
				claims({ email_verified: false }),
				claims({ iss: "https://evil.example" }),
				claims({ exp: NOW - 120, iat: NOW - 3720 }),
			],
			(body) =>
				Effect.flatMap(
					Effect.promise(() => sign(body)),
					reasonOf,
				),
		)
		assert.deepStrictEqual(reasons, [
			"wrong_audience",
			"wrong_account",
			"wrong_account",
			"wrong_issuer",
			"expired",
		])

		// refuses a forged signature, an unknown key id, a tampered payload and garbage
		const forged = yield* Effect.promise(() => sign(claims(), { key: otherKey }))
		const unknownKid = yield* Effect.promise(() => sign(claims(), { kid: "rotated-in" }))
		const good = yield* Effect.promise(() => sign(claims()))
		const [header, , signature] = Str.split(".")(good)
		const swapped = base64url(JSON.stringify(claims({ email: "x@y.iam.gserviceaccount.com" })))
		const tampered = `${header}.${swapped}.${signature}`
		assert.deepStrictEqual(
			yield* Effect.forEach([forged, unknownKid, tampered, "not.a.jwt", "abc"], reasonOf),
			["bad_signature", "unknown_key", "bad_signature", "malformed", "malformed"],
		)
	}),
)

/** Google's certs endpoint, answering each fetch once `gate` opens. */
const googleCerts = (gate: Deferred.Deferred<void>, status: number) => {
	let fetches = 0
	const client = HttpClient.make((request) =>
		Effect.gen(function* () {
			fetches += 1
			yield* Deferred.await(gate)
			return HttpClientResponse.fromWeb(request, new Response(certs, { status }))
		}),
	)
	const layer = Layer.effect(GooglePushTokens, GooglePushTokens.make).pipe(
		Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
	)
	return { layer, fetches: () => fetches }
}

it.effect("accepts pushes that arrive while a fresh Worker is still fetching Google's keys", () =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW_MS)
		const gate = yield* Deferred.make<void>()
		const google = googleCerts(gate, 200)
		const token = yield* Effect.promise(() => sign(claims()))
		yield* Effect.gen(function* () {
			const tokens = yield* GooglePushTokens
			const verify = tokens.verify(token, { audience: ENDPOINT, email: ACCOUNT })
			const first = yield* Effect.forkChild(verify, { startImmediately: true })
			const second = yield* Effect.forkChild(verify, { startImmediately: true })
			yield* Deferred.succeed(gate, undefined)
			assert.strictEqual((yield* Fiber.join(first)).email, ACCOUNT)
			assert.strictEqual((yield* Fiber.join(second)).email, ACCOUNT)
			// Later pushes reuse the keys, and a made-up key id does not fetch them again.
			yield* verify
			const forged = yield* Effect.promise(() => sign(claims(), { kid: "made-up" }))
			yield* Effect.flip(tokens.verify(forged, { audience: ENDPOINT, email: ACCOUNT }))
			assert.strictEqual(google.fetches(), 2)
		}).pipe(Effect.provide(google.layer))
	}),
)

it.effect("asks Google for keys at most five times a minute while it has none", () =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW_MS)
		const gate = yield* Deferred.make<void>()
		yield* Deferred.succeed(gate, undefined)
		const google = googleCerts(gate, 503)
		const token = yield* Effect.promise(() => sign(claims()))
		yield* Effect.gen(function* () {
			const tokens = yield* GooglePushTokens
			const reason = tokens.verify(token, { audience: ENDPOINT, email: ACCOUNT }).pipe(
				Effect.flip,
				Effect.map((error) => error.reason),
			)
			const flood = yield* Effect.forEach(Arr.range(1, 20), () => reason, { concurrency: "unbounded" })
			assert.deepStrictEqual(Arr.dedupe(flood), ["keys_unavailable"])
			assert.strictEqual(google.fetches(), 5)
			yield* TestClock.adjust("61 seconds")
			yield* reason
			assert.strictEqual(google.fetches(), 6)
		}).pipe(Effect.provide(google.layer))
	}),
)
