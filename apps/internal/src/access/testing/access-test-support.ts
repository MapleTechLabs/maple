/** Test keys, tokens and a certs endpoint for the Access checks. */
import { Effect, Layer, Number as Num } from "effect"
import { Base64Url } from "effect/encoding"
import { HttpClient, HttpClientResponse } from "effect/http"
import { certsUrl } from "../jwks.ts"
import type { AccessConfig } from "../verify.ts"

export const TEAM = "maple-test.cloudflareaccess.com"
export const AUD = "aud-tag-1234"
export const CONFIG: AccessConfig = { teamDomain: TEAM, aud: AUD }
export const NOW_MS = 1_800_000_000_000
export const NOW_S = 1_800_000_000

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const

export const generate = () =>
	crypto.subtle.generateKey(
		{ ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
		true,
		["sign", "verify"],
	)

export const encodeJson = (value: unknown) => Base64Url.encode(JSON.stringify(value))

export const sign = async (
	keys: CryptoKeyPair,
	claims: Record<string, unknown>,
	header: Record<string, unknown>,
) => {
	const input = `${encodeJson(header)}.${encodeJson(claims)}`
	const signature = await crypto.subtle.sign(RS256, keys.privateKey, new TextEncoder().encode(input))
	return `${input}.${Base64Url.encode(new Uint8Array(signature))}`
}

export const goodClaims = (overrides: Record<string, unknown> = {}) => ({
	aud: [AUD],
	iss: `https://${TEAM}`,
	exp: Num.sum(NOW_S, 3600),
	nbf: Num.subtract(NOW_S, 10),
	iat: Num.subtract(NOW_S, 10),
	email: "staff@maple.dev",
	...overrides,
})

export const publicJwk = async (keys: CryptoKeyPair, kid: string) => ({
	...(await crypto.subtle.exportKey("jwk", keys.publicKey)),
	kid,
})

/** A certs endpoint serving `current()` with `status()`, counting fetches. */
export const certsServer = (current: () => ReadonlyArray<unknown>, status: () => number = () => 200) => {
	const state = { fetches: 0, urls: new Array<string>() }
	const client = HttpClient.make((request) =>
		Effect.sync(() => {
			state.fetches = Num.increment(state.fetches)
			state.urls.push(request.url)
			return HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify({ keys: current(), public_cert: {} }), {
					status: status(),
					headers: { "content-type": "application/json" },
				}),
			)
		}),
	)
	return { state, layer: Layer.succeed(HttpClient.HttpClient, client) }
}

export { certsUrl }
