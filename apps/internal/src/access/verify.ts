/**
 * Defence in depth behind Cloudflare Access: every request must carry an Access JWT for this
 * application, signed RS256 by the team's current key, unexpired, for a `@maple.dev` email.
 * The denial reason is for logs and spans only; the response never says which check failed.
 */
import { Array as Arr, Clock, Effect, Number as Num, Option, Schema, String as Str } from "effect"
import { Base64Url } from "effect/encoding"
import { type JwksCache, JwksUnavailable, keyFor, RS256 } from "./jwks.ts"

export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion"
export const ALLOWED_EMAIL_DOMAIN = "maple.dev"
/** Tolerated clock difference between Access and this isolate, for `exp` and `nbf`. */
export const CLOCK_SKEW_SECONDS = 60

export interface AccessConfig {
	/** The team domain, e.g. `maple.cloudflareaccess.com`; the token's `iss` is its origin. */
	readonly teamDomain: string
	/** The Access application's AUD tag. */
	readonly aud: string
}

export type AccessDenialReason =
	| "missing"
	| "malformed"
	| "algorithm"
	| "unknown_key"
	| "signature"
	| "audience"
	| "issuer"
	| "expired"
	| "not_yet_valid"
	| "email"
	| "jwks_unavailable"

export class AccessDenied extends Schema.TaggedError<AccessDenied>()("@maple/internal/AccessDenied", {
	reason: Schema.String,
}) {}

export interface AccessIdentity {
	readonly email: string
}

const JwtHeader = Schema.Struct({ alg: Schema.String, kid: Schema.optional(Schema.String) })

const JwtClaims = Schema.Struct({
	aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
	iss: Schema.String,
	exp: Schema.Number,
	nbf: Schema.optional(Schema.Number),
	email: Schema.optional(Schema.String),
})

const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(JwtHeader))
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(JwtClaims))

const deny = (reason: AccessDenialReason) => Effect.fail(new AccessDenied({ reason }))

const segment = (value: string) => Option.getSuccess(Base64Url.decode(value))
const segmentText = (value: string) => Option.getSuccess(Base64Url.decodeString(value))

/** Exactly one `@`, a non-empty local part, and the allowed domain (case-insensitive). */
export const isAllowedEmail = (email: string): boolean => {
	const parts = Str.split("@")(Str.toLowerCase(Str.trim(email)))
	return parts.length === 2 && Str.isNonEmpty(parts[0] ?? "") && (parts[1] ?? "") === ALLOWED_EMAIL_DOMAIN
}

const verifySignature = (key: CryptoKey, signature: Uint8Array, signed: string) =>
	Effect.tryPromise({
		try: () =>
			crypto.subtle.verify(RS256, key, new Uint8Array(signature), new TextEncoder().encode(signed)),
		catch: () => new AccessDenied({ reason: "signature" }),
	})

/** Verify `token` (the `Cf-Access-Jwt-Assertion` value) against `config`. */
export const verifyAccessJwt = (cache: JwksCache, config: AccessConfig, token: string | null | undefined) =>
	Effect.gen(function* () {
		if (token === null || token === undefined || Str.isEmpty(Str.trim(token)))
			return yield* deny("missing")
		const parts = Str.split(".")(Str.trim(token))
		const [rawHeader, rawClaims, rawSignature] = parts
		if (
			parts.length !== 3 ||
			rawHeader === undefined ||
			rawClaims === undefined ||
			rawSignature === undefined
		) {
			return yield* deny("malformed")
		}
		const header = Option.flatMap(segmentText(rawHeader), decodeHeader)
		if (Option.isNone(header)) return yield* deny("malformed")
		// Only RS256: `none`, HS256 with the public key as secret and every other alg are refused.
		if (header.value.alg !== "RS256") return yield* deny("algorithm")
		const kid = header.value.kid
		if (kid === undefined || Str.isEmpty(kid)) return yield* deny("malformed")
		const claims = Option.flatMap(segmentText(rawClaims), decodeClaims)
		const signature = segment(rawSignature)
		if (Option.isNone(claims) || Option.isNone(signature)) return yield* deny("malformed")

		const key = yield* keyFor(cache, config.teamDomain, kid)
		if (Option.isNone(key)) return yield* deny("unknown_key")
		const valid = yield* verifySignature(key.value, signature.value, `${rawHeader}.${rawClaims}`)
		if (!valid) return yield* deny("signature")

		const { aud, iss, exp, nbf, email } = claims.value
		const audiences = typeof aud === "string" ? [aud] : aud
		if (Str.isEmpty(config.aud) || !Arr.contains(audiences, config.aud)) return yield* deny("audience")
		if (iss !== `https://${config.teamDomain}`) return yield* deny("issuer")
		const nowMs = yield* Clock.currentTimeMillis
		const nowSeconds = Num.divideUnsafe(nowMs, 1000)
		if (Num.sum(exp, CLOCK_SKEW_SECONDS) <= nowSeconds) return yield* deny("expired")
		if (nbf !== undefined && Num.subtract(nbf, CLOCK_SKEW_SECONDS) > nowSeconds) {
			return yield* deny("not_yet_valid")
		}
		if (email === undefined || !isAllowedEmail(email)) return yield* deny("email")
		return { email: Str.toLowerCase(Str.trim(email)) } satisfies AccessIdentity
	}).pipe(
		Effect.catchTag("@maple/internal/JwksUnavailable", (error: JwksUnavailable) =>
			Effect.logWarning("Access certs unavailable").pipe(
				Effect.annotateLogs({ "error.message": error.message }),
				Effect.andThen(deny("jwks_unavailable")),
			),
		),
	)
