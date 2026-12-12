import { MODEL_OIDC_AUDIENCE, modelOidcIssuer } from "@maple/domain/model-oidc"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { Env } from "@maple/backend/platform/Env"
import { makeOidcSigner, type OidcSigner, oidcDiscovery } from "@maple/backend/services/integrations/aws/oidc"

/**
 * Maple's OIDC issuer for model endpoints, `{MAPLE_API_BASE_URL}/oidc/models`: a gateway (or a
 * provider account) trusts this issuer, so an org federates its model credential instead of
 * pasting a key. Same signing key and JWKS shape as `/oidc/aws`, a different audience, so the two
 * cannot be replayed for each other.
 *
 * The issuer comes from configuration, never from request headers: a customer's gateway trusts it
 * as is. Public and cacheable, as a verifier expects.
 */
const PUBLIC_CACHE = { "cache-control": "public, max-age=300" }

export const ModelsOidcRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const env = yield* Env
		const issuer = modelOidcIssuer(env.MAPLE_API_BASE_URL)
		// No key, or one that does not load: the issuer is absent, as a verifier sees it.
		const signer = yield* Option.match(env.MAPLE_AWS_OIDC_SIGNING_KEY, {
			onNone: () => Effect.succeedNone,
			onSome: (key) =>
				makeOidcSigner(issuer, MODEL_OIDC_AUDIENCE, key).pipe(
					Effect.tapError((error) =>
						Effect.logWarning(`Model OIDC issuer disabled: ${error.message}`),
					),
					Effect.option,
				),
		})
		const notFound = HttpServerResponse.jsonUnsafe(
			{ error: "This Maple deployment has no model OIDC issuer." },
			{ status: 404 },
		)
		const serve = <A extends object>(body: (signer: OidcSigner) => A) =>
			Effect.succeed(
				Option.match(signer, {
					onNone: () => notFound,
					onSome: (found) => HttpServerResponse.jsonUnsafe(body(found), { headers: PUBLIC_CACHE }),
				}),
			)
		yield* router.add(
			"GET",
			"/oidc/models/.well-known/openid-configuration",
			serve(() => oidcDiscovery(issuer)),
		)
		yield* router.add("GET", "/oidc/models/jwks.json", serve((found) => ({ keys: [found.jwk] })))
	}),
)
