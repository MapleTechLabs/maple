/**
 * Maple's OIDC identity, minted for a third party that trusts this issuer: customer AWS roles (no
 * AWS credential is held) and model gateways (no provider key is held). One RSA key signs both; its
 * public half is the JWKS the API serves, under one issuer path per audience.
 */
import { AWS_OIDC_AUDIENCE } from "@maple/domain/aws"
import { Effect, Redacted, Schema } from "effect"
import { base64url, pemToPkcs8, RS256, signJwt } from "@maple/backend/platform/jwt"
import { AwsOidcKeyError } from "./errors"

/** A token is only accepted while it is valid; Maple mints one right before each call. */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const TOKEN_SECONDS = 300
/** A model call runs inside a turn that outlives RT's 5 minutes, so its token gets a longer life. */
export const MODEL_TOKEN_SECONDS = 900

export interface OidcJwk {
	readonly kty: "RSA"
	readonly n: string
	readonly e: string
	readonly kid: string
	readonly alg: "RS256"
	readonly use: "sig"
}

export interface OidcSigner {
	readonly issuer: string
	/** What the token is for: `sts.amazonaws.com` for AWS, `maple-models` for a model endpoint. */
	readonly audience: string
	readonly jwk: OidcJwk
	/** A token for `subject`, valid from `nowMs` for this signer's lifetime. */
	readonly mint: (subject: string, nowMs: number) => Effect.Effect<Redacted.Redacted, AwsOidcKeyError>
}

/** The discovery document the trusting party reads from `{issuer}/.well-known/openid-configuration`. */
export const oidcDiscovery = (issuer: string) => ({
	issuer,
	jwks_uri: `${issuer}/jwks.json`,
	response_types_supported: ["id_token"],
	subject_types_supported: ["public"],
	id_token_signing_alg_values_supported: ["RS256"],
	claims_supported: ["aud", "exp", "iat", "iss", "sub"],
})

/** The signer for a PKCS#8 PEM RSA key. Its `kid` is the key's RFC 7638 thumbprint. */
export const makeOidcSigner = Effect.fn("makeOidcSigner")(function* (
	issuer: string,
	audience: string,
	privateKeyPem: Redacted.Redacted,
	seconds = TOKEN_SECONDS,
) {
	const failed = (message: string) => (cause: unknown) => new AwsOidcKeyError({ message, cause })
	const key = yield* Effect.tryPromise({
		try: () =>
			crypto.subtle.importKey("pkcs8", pemToPkcs8(Redacted.value(privateKeyPem)), RS256, true, [
				"sign",
			]),
		catch: failed("The AWS OIDC signing key is not a PKCS#8 RSA key"),
	})
	const exported = yield* Effect.tryPromise({
		try: () => crypto.subtle.exportKey("jwk", key),
		catch: failed("The AWS OIDC signing key cannot be exported"),
	})
	const { n, e } = exported
	if (n === undefined || e === undefined) {
		return yield* new AwsOidcKeyError({ message: "The OIDC signing key has no public half" })
	}
	const thumbprint = yield* Effect.tryPromise({
		try: () =>
			crypto.subtle.digest("SHA-256", new TextEncoder().encode(encodeJson({ e, kty: "RSA", n }))),
		catch: failed("Hashing the AWS OIDC key failed"),
	})
	const jwk: OidcJwk = { kty: "RSA", n, e, kid: base64url(thumbprint), alg: "RS256", use: "sig" }
	const header = { alg: "RS256", typ: "JWT", kid: jwk.kid }

	const mint = (subject: string, nowMs: number) => {
		const iat = Math.floor(nowMs / 1000)
		return signJwt(key, RS256, header, {
			iss: issuer,
			sub: subject,
			aud: audience,
			iat,
			// A minute of allowance for the verifier's clock running behind.
			nbf: iat - 60,
			exp: iat + seconds,
		}).pipe(
			Effect.mapBoth({
				onSuccess: Redacted.make,
				onFailure: (error) => failed("Signing the OIDC token failed")(error.cause),
			}),
		)
	}

	return { issuer, audience, jwk, mint } satisfies OidcSigner
})

/** The signer for AWS: customer roles trust `sts.amazonaws.com` as the audience. */
export const makeAwsOidcSigner = (issuer: string, privateKeyPem: Redacted.Redacted) =>
	makeOidcSigner(issuer, AWS_OIDC_AUDIENCE, privateKeyPem)

/** Both names the callers already use; the signer and key are shared. */
export type AwsOidcSigner = OidcSigner
export type AwsOidcJwk = OidcJwk
export const awsOidcDiscovery = oidcDiscovery
